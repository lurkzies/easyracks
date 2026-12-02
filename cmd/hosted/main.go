// Command rack-planner-hosted is Rack Planner as deployed on a domain: the
// same app as the self-hosted one, with security headers and graceful shutdown.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"rackplanner/core"
	"rackplanner/internal/server"
	"rackplanner/web"
)

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

// config is what the environment says about where to listen.
type config struct {
	Addr string
}

// loadConfig reads RACKPLANNER_ADDR (a full listen address) or PORT (as set by
// most hosting platforms), defaulting to :8080 on every interface.
func loadConfig(getenv func(string) string) (config, error) {
	if addr := strings.TrimSpace(getenv("RACKPLANNER_ADDR")); addr != "" {
		return config{Addr: addr}, nil
	}
	port := strings.TrimSpace(getenv("PORT"))
	if port == "" {
		return config{Addr: ":8080"}, nil
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return config{}, fmt.Errorf("PORT %q is not a port number from 1 to 65535", port)
	}
	return config{Addr: ":" + port}, nil
}

func main() {
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println("rack-planner-hosted", version)
		return
	}

	cfg, err := loadConfig(os.Getenv)
	if err != nil {
		log.Fatal(err)
	}
	presets, err := core.EmbeddedPresets()
	if err != nil {
		log.Fatalf("presets/components.json: %v", err)
	}
	h := server.New(server.Options{WebFS: web.Files, Presets: presets, Edition: server.EditionHosted, Hardened: true})
	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		log.Fatal(err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	log.Printf("Rack Planner %s (hosted) listening on %s", version, ln.Addr())
	if err := server.Serve(ctx, server.NewHTTPServer(cfg.Addr, h, true), ln, 15*time.Second); err != nil {
		log.Fatal(err)
	}
	log.Print("shut down")
}
