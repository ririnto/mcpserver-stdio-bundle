import base64
import json
import os
import re
import sys
from argparse import ArgumentParser
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


def request(url, headers):
    return urlopen(Request(url, headers=headers), timeout=30)


def find_release(tag, jar):
    repo = os.environ["GITHUB_REPOSITORY"]
    releases = f"{os.environ['GITHUB_API_URL']}/repos/{repo}/releases"
    github_headers = {"Authorization": f"Bearer {os.environ['GH_TOKEN']}", "Accept": "application/vnd.github+json"}

    try:
        with request(f"{releases}/tags/{tag}", github_headers) as response:
            release = json.load(response)
    except HTTPError as error:
        error.close()
        if error.code != 404:
            raise
        page = 1
        while True:
            with request(f"{releases}?per_page=100&page={page}", github_headers) as response:
                entries = json.load(response)
            matches = [entry for entry in entries if entry["tag_name"] == tag]
            if len(matches) > 1:
                sys.exit(f"Multiple GitHub releases match {tag}; resolve them before retrying")
            if matches or len(entries) < 100:
                release = matches[0] if matches else None
                break
            page += 1

    bundle = None
    stale_asset = None
    if release is not None:
        if release["tag_name"] != tag or type(release["draft"]) is not bool:
            sys.exit(f"Invalid GitHub release response for {tag}")
        for asset in release["assets"]:
            if asset["name"] == jar:
                if asset["state"] == "uploaded" and asset["size"] > 0:
                    bundle = asset
                else:
                    stale_asset = asset["id"]
        if bundle is None and release.get("immutable"):
            sys.exit(f"Immutable GitHub release {release['id']} for {tag} is missing {jar}")
    return release, bundle, stale_asset


def manifest_digest(registry, image, reference, headers):
    try:
        with request(f"{registry}/v2/{image}/manifests/{reference}", headers) as response:
            value = response.headers.get("Docker-Content-Digest", "")
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", value):
                sys.exit(f"GHCR returned no valid manifest digest for {image}:{reference}")
            return value
    except HTTPError as error:
        with error:
            if error.code != 404 or json.load(error)["errors"][0]["code"] not in ("MANIFEST_UNKNOWN", "NAME_UNKNOWN"):
                raise
        return ""


def image_state(tag, complete, new_release):
    version = tag.removeprefix("v")
    registry = os.environ["REGISTRY_URL"]
    image = os.environ["GITHUB_REPOSITORY"].lower()
    query = urlencode({"service": "ghcr.io", "scope": f"repository:{image}:pull"})
    credentials = base64.b64encode(f"{os.environ['GITHUB_ACTOR']}:{os.environ['GH_TOKEN']}".encode()).decode()
    with request(f"{registry}/token?{query}", {"Authorization": f"Basic {credentials}"}) as response:
        headers = {
            "Authorization": f"Bearer {json.load(response)['token']}",
            "Accept": "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json",
        }

    version_digest = manifest_digest(registry, image, version, headers)
    tag_digest = manifest_digest(registry, image, tag, headers)
    if version_digest and tag_digest and version_digest != tag_digest:
        sys.exit(f"GHCR tags {image}:{version} and {image}:{tag} point to different digests")
    digest = tag_digest or version_digest
    if complete and not digest:
        sys.exit(f"GHCR has no versioned image digest for published release {tag}")
    aliases = []
    if digest:
        aliases = [ref for ref, value in ((version, version_digest), (tag, tag_digest)) if not value]
        if not complete:
            latest = manifest_digest(registry, image, "latest", headers)
            if latest and latest != digest and new_release:
                sys.exit(f"GHCR {image}:latest points elsewhere; registry state cannot show whether {tag} previously updated it")
            if not latest:
                aliases.append("latest")
    return digest, aliases


def main():
    parser = ArgumentParser()
    parser.add_argument("tag")
    parser.add_argument("--aliases-only", action="store_true")
    args = parser.parse_args()
    tag = args.tag
    if args.aliases_only:
        _, aliases = image_state(tag, complete=True, new_release=False)
        print("false" if aliases else "true")
        return

    version = tag.removeprefix("v")
    jar = f"{os.environ['JAR_BASENAME']}-{version}-{os.environ['CLASSIFIER']}.jar"
    release, bundle, stale_asset = find_release(tag, jar)
    complete = release is not None and not release["draft"] and bundle is not None
    digest, aliases = image_state(tag, complete, release is None)
    if digest:
        print(f"Reusing GHCR image {os.environ['GITHUB_REPOSITORY'].lower()}@{digest}")

    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
        print(f"tag={tag}", f"version={version}", f"jar={jar}",
              f"complete={str(complete).lower()}", f"image_digest={digest}",
              f"aliases={' '.join(aliases)}", f"build_jar={str(not complete and (bundle is None or not digest)).lower()}",
              sep="\n", file=output)
        if release is not None:
            print(f"release_id={int(release['id'])}", f"draft={str(release['draft']).lower()}", sep="\n", file=output)
            if bundle is None:
                print(f"upload_url={release['upload_url'].split('{', 1)[0]}", file=output)
                if stale_asset is not None:
                    print(f"stale_asset={int(stale_asset)}", file=output)


if __name__ == "__main__":
    main()
