// Command rack-planner is the self-hostable Rack Planner server.
package main

import (
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"

	"rackplanner/core"
	"rackplanner/internal/server"
	"rackplanner/web"
)

func main() {
	addr := flag.String("addr", "localhost:8080", "address to listen on")
	dev := flag.Bool("dev", false, "serve web/ from disk so frontend edits show up without a rebuild")
	flag.Parse()

	presets, err := core.EmbeddedPresets()
	if err != nil {
		log.Fatalf("presets/components.json: %v", err)
	}
	var files fs.FS = web.Files
	if *dev {
		files = os.DirFS("web")
	}

	log.Printf("Rack Planner running at http://%s", *addr)
	log.Fatal(http.ListenAndServe(*addr, server.New(server.Options{WebFS: files, Presets: presets})))
}
