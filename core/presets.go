package core

import _ "embed"

//go:embed presets/components.json
var presetsJSON []byte

// EmbeddedPresets loads the built-in components compiled into the binary.
func EmbeddedPresets() (*Presets, error) { return LoadPresets(presetsJSON) }
