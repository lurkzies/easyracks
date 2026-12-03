# Rack Planner builds. Everything is plain Go with no cgo, so any target can be
# cross-compiled from any machine: `make dist` builds them all.

GO      ?= go
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
LDFLAGS := -s -w -X main.version=$(VERSION)
export CGO_ENABLED = 0

# The three products. The standalone one is "desktop".
SELFHOST := rack-planner
HOSTED   := rack-planner-hosted
DESKTOP  := rack-planner-desktop

.PHONY: all test build dist checksums clean docker-selfhost docker-hosted FORCE
FORCE:

all: test build

# Go tests, then the geometry tests if Node happens to be installed (the app
# itself never needs it).
test:
	$(GO) vet ./...
	$(GO) test ./...
	@if command -v node >/dev/null 2>&1; then node --test web/; else echo "node not found: skipping the geometry tests"; fi

# Builds for this machine into bin/.
build:
	$(GO) build -trimpath -ldflags '$(LDFLAGS)' -o bin/$(SELFHOST) ./cmd/selfhost
	$(GO) build -trimpath -ldflags '$(LDFLAGS)' -o bin/$(HOSTED) ./cmd/hosted
	$(GO) build -trimpath -ldflags '$(LDFLAGS)' -o bin/$(DESKTOP) ./cmd/desktop

# Release binaries for every product into dist/:
#   standalone  rack-planner-desktop-{linux-amd64,linux-arm64,windows-amd64.exe}
#   self-host   rack-planner-{linux-amd64,linux-arm64,windows-amd64.exe}
#   hosted      rack-planner-hosted-{linux-amd64,linux-arm64}
DIST_TARGETS := \
	$(DESKTOP)-linux-amd64 $(DESKTOP)-linux-arm64 $(DESKTOP)-windows-amd64.exe \
	$(SELFHOST)-linux-amd64 $(SELFHOST)-linux-arm64 $(SELFHOST)-windows-amd64.exe \
	$(HOSTED)-linux-amd64 $(HOSTED)-linux-arm64

dist: $(addprefix dist/,$(DIST_TARGETS)) checksums

# dist/<command>-<os>-<arch>[.exe]: the command name picks the package.
dist/%: FORCE
	@name=$(basename $(notdir $@) .exe); \
	arch=$${name##*-}; rest=$${name%-*}; os=$${rest##*-}; cmd=$${rest%-*}; \
	case $$cmd in \
	  $(SELFHOST)) pkg=./cmd/selfhost ;; \
	  $(HOSTED))   pkg=./cmd/hosted ;; \
	  $(DESKTOP))  pkg=./cmd/desktop ;; \
	  *) echo "unknown command in $@"; exit 1 ;; \
	esac; \
	echo "building $@"; \
	GOOS=$$os GOARCH=$$arch $(GO) build -trimpath -ldflags '$(LDFLAGS)' -o $@ $$pkg

checksums:
	cd dist && sha256sum $(DIST_TARGETS) > SHA256SUMS

clean:
	rm -rf bin dist

# Container images (see deploy/Dockerfile). Use `make docker-selfhost DOCKER=podman` for Podman.
DOCKER ?= docker
docker-selfhost:
	$(DOCKER) build -f deploy/Dockerfile --build-arg EDITION=selfhost --build-arg VERSION=$(VERSION) -t rack-planner:$(VERSION) .
docker-hosted:
	$(DOCKER) build -f deploy/Dockerfile --build-arg EDITION=hosted --build-arg VERSION=$(VERSION) -t rack-planner-hosted:$(VERSION) .
