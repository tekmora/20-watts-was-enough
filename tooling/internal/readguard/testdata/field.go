package fixture

func field(os struct{ ReadFile func(string) ([]byte, error) }, path string) ([]byte, error) {
	return os.ReadFile(path)
}
