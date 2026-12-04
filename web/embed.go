// Package web holds the frontend, compiled into the binary.
package web

import "embed"

// Files is the frontend. The JavaScript tests next to it are not included.
//
//go:embed index.html app.js geometry.js power.js menu.js style.css
var Files embed.FS
