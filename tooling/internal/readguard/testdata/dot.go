package fixture

import . "os"

func dot(path string) ([]byte, error) {
	return ReadFile(path)
}
