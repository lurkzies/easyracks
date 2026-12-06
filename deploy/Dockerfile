# EasyRacks container image. Build from the repository root:
#   docker build -f deploy/Dockerfile --build-arg EDITION=selfhost -t easyracks .
#   docker build -f deploy/Dockerfile --build-arg EDITION=hosted   -t easyracks-hosted .
# EDITION picks the product: selfhost or hosted.

ARG GO_VERSION=1.27
FROM golang:${GO_VERSION}-alpine AS build
ARG EDITION=selfhost
ARG VERSION=dev
WORKDIR /src
COPY go.mod ./
COPY core ./core
COPY internal ./internal
COPY web ./web
COPY cmd ./cmd
RUN test "${EDITION}" = selfhost -o "${EDITION}" = hosted \
 && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/easyracks ./cmd/${EDITION}

# Nothing to run but the binary: no shell, no libraries, no root.
FROM scratch
COPY --from=build /out/easyracks /easyracks
USER 65532:65532
EXPOSE 8080
# Both commands read EASYRACKS_ADDR; inside a container they listen on every interface.
ENV EASYRACKS_ADDR=:8080
ENTRYPOINT ["/easyracks"]
