// Command easyracks is the self-hostable easyRacks server.
package main

import (
	"flag"
	"fmt"
	"io/fs"
	"log"
	"os"
	"strings"

	"rackplanner/core"
	"rackplanner/internal/server"
	"rackplanner/web"
)

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

// defaultAddr is where to listen unless -addr says otherwise: EASYRACKS_ADDR
// if set (a container sets it to listen on every interface), else this
// computer only.
func defaultAddr(getenv func(string) string) string {
	if a := strings.TrimSpace(getenv("EASYRACKS_ADDR")); a != "" {
		return a
	}
	return "localhost:8080"
}

func main() {
	addr := flag.String("addr", defaultAddr(os.Getenv), "address to listen on (default $EASYRACKS_ADDR, or localhost:8080)")
	dev := flag.Bool("dev", false, "serve web/ from disk so frontend edits show up without a rebuild")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println("easyracks", version)
		return
	}

	presets, err := core.EmbeddedPresets()
	if err != nil {
		log.Fatalf("presets/components.json: %v", err)
	}
	var files fs.FS = web.Files
	if *dev {
		files = os.DirFS("web")
	}

	h := server.New(server.Options{WebFS: files, Presets: presets, Edition: server.EditionSelfHost})
	log.Printf("easyRacks %s running at http://%s", version, *addr)
	log.Fatal(server.NewHTTPServer(*addr, h, false).ListenAndServe())
}
