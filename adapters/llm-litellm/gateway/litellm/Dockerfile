# Nova's LiteLLM: the official PyPI wheel, hash-locked, without LiteLLM's enterprise code.
# Built locally, never pulled; nothing in it updates itself (spec 13 #23).
FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
COPY requirements.txt /tmp/requirements.txt
# --require-hashes: a file that is not byte for byte the locked one stops the build.
# --no-deps: nothing that is not in the lock file. --only-binary: no package's build script runs.
# Then: the prebuilt admin site (not in the tagged source) goes, the build fails if any
# enterprise package is there, and pip goes too, so nothing in the container can install.
RUN pip install --no-cache-dir --no-deps --only-binary :all: --require-hashes -r /tmp/requirements.txt \
 && cd /usr/local/lib/python3.13/site-packages \
 && rm -r litellm/proxy/_experimental/out \
 && test ! -e litellm_enterprise && test ! -e litellm/enterprise && test ! -e litellm/proxy/enterprise \
 && pip uninstall -y --root-user-action=ignore pip \
 && rm /tmp/requirements.txt
COPY entrypoint.sh /entrypoint.sh
USER 65534:65534
ENTRYPOINT ["/bin/sh", "/entrypoint.sh"]
