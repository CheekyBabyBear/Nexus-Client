package sysinfo

import "testing"

func TestVendorEncoders(t *testing.T) {
	cases := map[string]string{
		"NVIDIA GeForce RTX 3070": "nvidia", "AMD Radeon RX 6700 XT": "amd", "Intel(R) Arc(TM) A770": "intel", "Microsoft Basic Display Adapter": "unknown",
	}
	for name, want := range cases {
		if v, enc := VendorEncoders(name); v != want || len(enc) == 0 {
			t.Errorf("%s: got %s %v", name, v, enc)
		}
	}
	if _, enc := VendorEncoders("NVIDIA GeForce RTX 4070"); enc[len(enc)-1] != "nvenc-av1" {
		t.Errorf("RTX 40 series should list AV1: %v", enc)
	}
}
