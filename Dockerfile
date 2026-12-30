# harmony hub/edge runtime image: node 22 + docker CLI (docker cards) + git
# Build on ai4090: docker build -t harmony-hub:latest D:\harmony
FROM docker.m.daocloud.io/library/node:22-alpine
RUN apk add --no-cache docker-cli git python3 py3-flask
