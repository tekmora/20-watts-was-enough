package fixture

import o "os"

func shadow(input any) {
	switch o := input.(type) {
	case [len([1]any{o.ReadFile})]byte:
		// Only the case body sees the variable o instead of the package.
		_ = o
	}
}
