package main

import "testing"

func TestDefaultAddr(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	tests := []struct {
		name string
		env  map[string]string
		want string
	}{
		{"local only by default", nil, "localhost:8080"},
		{"RACKPLANNER_ADDR", map[string]string{"RACKPLANNER_ADDR": ":9000"}, ":9000"},
		{"blank is ignored", map[string]string{"RACKPLANNER_ADDR": "  "}, "localhost:8080"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := defaultAddr(env(tt.env)); got != tt.want {
				t.Errorf("defaultAddr = %q, want %q", got, tt.want)
			}
		})
	}
}
