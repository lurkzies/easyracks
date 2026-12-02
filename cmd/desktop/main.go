// Command rack-planner-desktop is the standalone Rack Planner: one executable
// that starts the app on this computer and opens it in the default browser.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"syscall"
	"time"

	"rackplanner/core"
	"rackplanner/internal/server"
	"rackplanner/web"
)

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

// defaultAddr is a fixed port on purpose. A browser keeps the plan (in
// localStorage) per address, so a different port on each launch would make
// the plan disappear every time the app was restarted.
const defaultAddr = "127.0.0.1:47821"

func main() {
	addr := flag.String("addr", defaultAddr, "address to listen on")
	noBrowser := flag.Bool("no-browser", false, "don't open the browser")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println("rack-planner-desktop", version)
		return
	}

	url := urlFor(*addr)
	ln, running, err := claim(*addr)
	if err != nil {
		log.Fatal(err)
	}
	if running {
		fmt.Printf("Rack Planner is already running at %s\n", url)
		if !*noBrowser {
			openBrowser(url)
		}
		return
	}

	presets, err := core.EmbeddedPresets()
	if err != nil {
		log.Fatalf("presets/components.json: %v", err)
	}
	h := server.New(server.Options{WebFS: web.Files, Presets: presets, Edition: server.EditionDesktop})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	fmt.Printf("Rack Planner %s is running at %s\nYour plan is saved in the browser. Press Ctrl+C to quit.\n", version, url)
	if !*noBrowser {
		openBrowser(url)
	}
	if err := server.Serve(ctx, server.NewHTTPServer(*addr, h, false), ln, 5*time.Second); err != nil {
		log.Fatal(err)
	}
}

// urlFor is the address to open in the browser for a listen address. Listening
// on every interface is reached through localhost.
func urlFor(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "http://" + addr + "/"
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "localhost"
	}
	return "http://" + net.JoinHostPort(host, port) + "/"
}

// browserCommand is the command that opens url in the default browser.
func browserCommand(goos, url string) (string, []string) {
	switch goos {
	case "windows":
		return "rundll32", []string{"url.dll,FileProtocolHandler", url}
	case "darwin":
		return "open", []string{url}
	default:
		return "xdg-open", []string{url}
	}
}

func openBrowser(url string) {
	name, args := browserCommand(runtime.GOOS, url)
	if err := exec.Command(name, args...).Start(); err != nil {
		fmt.Printf("Couldn't open a browser (%v). Open %s yourself.\n", err, url)
	}
}

// claim takes the listen address. If it's taken by another copy of this app,
// running is true and there's no listener: that copy should just be opened. If
// something else has it, the error says how to pick another address.
func claim(addr string) (ln net.Listener, running bool, err error) {
	ln, err = net.Listen("tcp", addr)
	if err == nil {
		return ln, false, nil
	}
	edition, probeErr := probe(addr)
	if probeErr == nil && edition == server.EditionDesktop {
		return nil, true, nil
	}
	return nil, false, fmt.Errorf("can't listen on %s (%v), and it isn't a running Rack Planner; pick another address with -addr", addr, err)
}

// probe asks whatever is listening on addr which Rack Planner edition it is.
func probe(addr string) (string, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "", err
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "127.0.0.1"
	}
	client := http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://" + net.JoinHostPort(host, port) + "/api/meta")
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("status %d", resp.StatusCode)
	}
	var meta struct {
		Edition string `json:"edition"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&meta); err != nil {
		return "", err
	}
	if meta.Edition == "" {
		return "", errors.New("not Rack Planner")
	}
	return meta.Edition, nil
}
