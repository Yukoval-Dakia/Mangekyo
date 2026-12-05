FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /sandbox
COPY python-harness.py node-harness.mjs entrypoint.mjs /sandbox/
RUN chmod 0444 /sandbox/python-harness.py /sandbox/node-harness.mjs /sandbox/entrypoint.mjs

USER 65534:65534
ENTRYPOINT ["node", "/sandbox/entrypoint.mjs"]
