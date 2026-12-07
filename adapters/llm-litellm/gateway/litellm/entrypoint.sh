# The access key comes from a file mounted read-only, so it is in neither the
# image, the arguments nor `docker inspect`.
set -eu
LITELLM_MASTER_KEY="$(cat /run/nova/key)"
export LITELLM_MASTER_KEY
exec litellm --config /run/nova/litellm.yaml --host 0.0.0.0 --port 4000 --num_workers 1 --telemetry False
