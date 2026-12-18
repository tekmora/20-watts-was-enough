package fixture

import o "os"

func alias(path string) ([]byte, error) {
	return o.ReadFile(path)
}
