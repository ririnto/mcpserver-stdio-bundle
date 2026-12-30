import base64
import json
import os
import re
import subprocess
import sys
from argparse import ArgumentParser
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urljoin, urlparse
from urllib.request import Request, urlopen


def request(url, headers):
    return urlopen(Request(url, headers=headers), timeout=30)


def resolve_commit(tag):
    ref = f"refs/tags/{tag}"
    result = subprocess.run(["git", "ls-remote", "--exit-code", "origin", ref, f"{ref}^{{}}"],
                            check=True, capture_output=True, text=True)
    refs = dict(line.split("\t")[::-1] for line in result.stdout.splitlines())
    commit = refs.get(f"{ref}^{{}}", refs.get(ref, ""))
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        sys.exit(f"Cannot resolve the exact tag {tag}")
    return commit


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
                if bundle is not None or stale_asset is not None:
                    sys.exit(f"Multiple release assets match {jar}")
                if asset["state"] == "uploaded" and asset["size"] > 0:
                    bundle = asset
                elif asset["state"] == "starter" and asset["size"] == 0:
                    stale_asset = asset["id"]
                else:
                    sys.exit(f"Unrecognized release asset state for {jar}")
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


def registry_access():
    registry = os.environ["REGISTRY_URL"]
    image = os.environ["GITHUB_REPOSITORY"].lower()
    query = urlencode({"service": "ghcr.io", "scope": f"repository:{image}:pull"})
    credentials = base64.b64encode(f"{os.environ['GITHUB_ACTOR']}:{os.environ['GH_TOKEN']}".encode()).decode()
    with request(f"{registry}/token?{query}", {"Authorization": f"Basic {credentials}"}) as response:
        headers = {
            "Authorization": f"Bearer {json.load(response)['token']}",
            "Accept": "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json",
        }
    return registry, image, headers


def image_state(tag, complete, access=None):
    version = tag.removeprefix("v")
    registry, image, headers = access if access is not None else registry_access()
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
    return digest, aliases


def version_rank(tag):
    numbers = [int(part) for part in tag.removeprefix("v").split(".")]
    while len(numbers) > 1 and numbers[-1] == 0:
        numbers.pop()
    return tuple(numbers)


def versioned_tags(registry, image, headers):
    endpoint = f"{registry}/v2/{image}/tags/list"
    url = f"{endpoint}?n=100"
    tags = set()
    visited = set()
    while url:
        if url in visited:
            sys.exit("GHCR returned a repeated tags page")
        visited.add(url)
        with request(url, headers) as response:
            data = json.load(response)
            page = data.get("tags")
            if data.get("name") != image or not isinstance(page, list) or any(not isinstance(ref, str) for ref in page):
                sys.exit("GHCR returned an invalid tags page")
            if any(ref in tags for ref in page) or len(page) != len(set(page)):
                sys.exit("GHCR returned overlapping tags pages")
            tags.update(page)
            link = response.headers.get("Link")
        if not link:
            break
        match = re.fullmatch(r'<([^>]+)>;\s*rel="next"', link)
        if not match:
            sys.exit("GHCR returned an invalid tags page link")
        url = urljoin(url, match.group(1))
        if urlparse(url)._replace(query="", fragment="").geturl() != endpoint:
            sys.exit("GHCR returned a different tags endpoint")
    return {ref for ref in tags if re.fullmatch(r"v?[0-9]+(?:\.[0-9]+)*", ref)}


def latest_plan(tag, expected=""):
    access = registry_access()
    digest, aliases = image_state(tag, complete=True, access=access)
    if aliases or (expected and digest != expected):
        sys.exit(f"Versioned image tags do not match the checked image for {tag}")
    registry, image, headers = access
    previous = manifest_digest(registry, image, "latest", headers)
    if previous == digest:
        return False, digest, previous
    tags = versioned_tags(registry, image, headers)
    if tag not in tags or tag.removeprefix("v") not in tags:
        sys.exit(f"GHCR tags inventory does not contain both versioned tags for {tag}")
    rank = version_rank(tag)
    if any(version_rank(ref) > rank for ref in tags):
        return False, digest, previous
    if previous:
        earlier = {ref.removeprefix("v") for ref in tags if version_rank(ref) < rank}
        for version in sorted(earlier, key=version_rank, reverse=True):
            digests = {manifest_digest(registry, image, ref, headers)
                       for ref in (version, f"v{version}") if ref in tags}
            if previous in digests:
                if digests != {previous}:
                    sys.exit(f"GHCR versioned tags for {version} disagree")
                return True, digest, previous
        sys.exit(f"GHCR {image}:latest does not resolve to a verified earlier version")
    return True, digest, previous


def main():
    parser = ArgumentParser()
    parser.add_argument("tag")
    parser.add_argument("--aliases-only", action="store_true")
    parser.add_argument("--resolve-tag", action="store_true")
    parser.add_argument("--expected-commit", default="")
    parser.add_argument("--check-image", default="")
    parser.add_argument("--latest-needed", action="store_true")
    parser.add_argument("--plan-latest", action="store_true")
    parser.add_argument("--expected-image", default="")
    parser.add_argument("--check-latest", default=None)
    parser.add_argument("--check-release", action="store_true")
    parser.add_argument("--expected-bundle", default="")
    args = parser.parse_args()
    tag = args.tag
    if not re.fullmatch(r"v[0-9]+(?:\.[0-9]+)*", tag):
        sys.exit(f"Invalid release tag {tag}")
    commit = resolve_commit(tag) if args.resolve_tag or args.expected_commit else ""
    if args.expected_commit and commit != args.expected_commit:
        sys.exit(f"Release tag {tag} changed from {args.expected_commit} to {commit}")
    if args.aliases_only:
        _, aliases = image_state(tag, complete=True)
        print("false" if aliases else "true")
        return
    if args.check_image:
        digest, aliases = image_state(tag, complete=True)
        if aliases or digest != args.check_image:
            sys.exit(f"Versioned image tags do not match {args.check_image}")
        print(digest)
        return
    if args.latest_needed or args.plan_latest:
        promote, digest, previous = latest_plan(tag, args.expected_image)
        if args.latest_needed:
            print(str(promote).lower())
        else:
            with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
                print(f"promote={str(promote).lower()}", f"digest={digest}", f"previous={previous}", sep="\n", file=output)
        return
    if args.check_latest is not None:
        registry, image, headers = registry_access()
        if manifest_digest(registry, image, "latest", headers) != args.check_latest:
            sys.exit("GHCR latest tag does not match the checked promotion")
        return
    version = tag.removeprefix("v")
    jar = f"{os.environ['JAR_BASENAME']}-{version}-{os.environ['CLASSIFIER']}.jar"
    release, bundle, stale_asset = find_release(tag, jar)
    complete = release is not None and not release["draft"] and bundle is not None
    bundle_digest = (bundle.get("digest") or "") if bundle else ""
    if bundle_digest and not re.fullmatch(r"sha256:[0-9a-f]{64}", bundle_digest):
        sys.exit(f"Invalid GitHub release asset digest for {jar}")
    if args.check_release:
        if not complete or not bundle_digest or (args.expected_bundle and bundle_digest != args.expected_bundle):
            sys.exit(f"Published release asset does not match the expected bundle for {tag}")
        print(bundle_digest)
        return
    digest, aliases = image_state(tag, complete)
    if digest:
        print(f"Reusing GHCR image {os.environ['GITHUB_REPOSITORY'].lower()}@{digest}")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
        print(f"tag={tag}", f"version={version}", f"jar={jar}", f"commit={commit}",
              f"bundle_digest={bundle_digest}", f"bundle_present={str(bundle is not None).lower()}",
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
