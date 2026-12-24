package vault

// BuildCatalogPaths is buildCatalog over plain relative paths.
func BuildCatalogPaths(paths []string) *Catalog {
	items := make([]CatalogItem, len(paths))
	for i, p := range paths {
		items[i] = CatalogItem{Rel: p}
	}
	return BuildCatalog(items, nil)
}

// ParseFrontmatter is parseFrontmatter: the frontmatter object, or nil when there is none or it is unparseable.
func ParseFrontmatter(text string) *FM { return splitFrontmatter(text).data }
