package fixture

import o "os"

func value(path string) ([]byte, error) {
	f := o.ReadFile
	return f(path)
}
