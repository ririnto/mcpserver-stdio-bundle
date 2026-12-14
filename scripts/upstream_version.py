import os
import re
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET


def download(url):
    for attempt in range(1, 4):
        try:
            with urllib.request.urlopen(url, timeout=30) as response:
                return response.read()
        except Exception as error:
            if attempt == 3:
                sys.exit(f"ERROR: failed to download metadata after {attempt} attempts: {error}")
            time.sleep(2 ** (attempt - 1))


def upstream_version(data):
    try:
        root = ET.fromstring(data)
    except ET.ParseError as error:
        sys.exit(f"ERROR: invalid metadata XML: {error}")
    release = root.findtext("./versioning/release") or root.findtext("./versioning/latest")
    if not release:
        versions = [v.text for v in root.findall("./versioning/versions/version") if v.text]
        if versions:
            release = versions[-1]
    if not release or not re.fullmatch(r"[0-9]+(\.[0-9]+)*", release):
        sys.exit("ERROR: cannot parse a valid upstream version")
    return release


if __name__ == "__main__":
    url = os.environ.get("METADATA_URL")
    if not url:
        sys.exit("ERROR: METADATA_URL is not set")
    print(upstream_version(download(url)))
