# Rack Planner container image. Build from the repository root:
#   docker build -f deploy/Dockerfile --build-arg EDITION=selfhost -t rack-planner .
#   docker build -f deploy/Dockerfile --build-arg EDITION=hosted   -t rack-planner-hosted .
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
 && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/rack-planner ./cmd/${EDITION}

# Nothing to run but the binary: no shell, no libraries, no root.
FROM scratch
COPY --from=build /out/rack-planner /rack-planner
USER 65532:65532
EXPOSE 8080
# Both commands read RACKPLANNER_ADDR; inside a container they listen on every interface.
ENV RACKPLANNER_ADDR=:8080
ENTRYPOINT ["/rack-planner"]
