package fixture

import "os"

func plain(path string) ([]byte, error) {
	return os.ReadFile(path)
}
