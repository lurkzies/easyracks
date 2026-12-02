package main

import "testing"

func TestLoadConfig(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	tests := []struct {
		name    string
		env     map[string]string
		want    string
		wantErr bool
	}{
		{"default", nil, ":8080", false},
		{"PORT", map[string]string{"PORT": "9000"}, ":9000", false},
		{"explicit address wins", map[string]string{"PORT": "9000", "RACKPLANNER_ADDR": "127.0.0.1:7000"}, "127.0.0.1:7000", false},
		{"blank PORT is the default", map[string]string{"PORT": "  "}, ":8080", false},
		{"PORT not a number", map[string]string{"PORT": "web"}, "", true},
		{"PORT too big", map[string]string{"PORT": "70000"}, "", true},
		{"PORT zero", map[string]string{"PORT": "0"}, "", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := loadConfig(env(tt.env))
			if (err != nil) != tt.wantErr {
				t.Fatalf("loadConfig error = %v, wantErr %v", err, tt.wantErr)
			}
			if got.Addr != tt.want {
				t.Errorf("Addr = %q, want %q", got.Addr, tt.want)
			}
		})
	}
}
