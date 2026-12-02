//go:build !windows

package main

import (
	"context"
	"fmt"
	"os"
)

// openWindow just prints the address on other systems (used for development and tests).
func openWindow(ctx context.Context, url string) error {
	fmt.Println(url)
	<-ctx.Done()
	return nil
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "nexus-launcher:", err)
	os.Exit(1)
}
