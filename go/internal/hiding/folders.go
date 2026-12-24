package hiding

import (
	"path/filepath"
	"slices"
	"strings"

	"kulis/internal/safe"
)

// followLinks also hides the folders behind the symbolic links that hidden.json names: an agent often records those
// (R100-B2). A path whose disk does not answer stays in links and is asked again (R101-D2).
func (g *Gate) followLinks() {
	g.links = slices.DeleteFunc(g.links, func(p string) bool {
		real, answered := g.resolver.RealPath(filepath.FromSlash(p))
		if real != "" {
			g.AlsoPath(real)
			clear(g.folders) // the answers so far did not know this folder
		}
		return answered
	})
}

func (g *Gate) cwdIsHidden(cwd string) bool {
	if cwd == "" {
		return false
	}
	if len(g.links) > 0 {
		g.followLinks()
	}
	if v, ok := g.folders[cwd]; ok {
		return v
	}
	sure := true
	hit := func() (hit bool) {
		defer func() {
			if recover() != nil {
				hit, sure = true, false // fail closed, and ask again
			}
		}()
		if g.folderIsHidden(cwd, &sure) {
			return true
		}
		// The same folder under the name behind a symbolic link (R100-B2).
		real, answered := g.resolver.RealPath(cwd)
		sure = sure && answered
		if real != "" && real != filepath.Clean(cwd) && g.folderIsHidden(real, &sure) {
			return true
		}
		// Not reachable, or the repository could not be looked up: it is one of the folders above, so any of their names
		// decides (R98-A2, R100-A2).
		return (!sure || !g.resolver.Reachable(cwd)) && (g.underHiddenName(cwd) || real != "" && g.underHiddenName(real))
	}()
	if !sure {
		return hit // the disk did not answer: asked again with the next event
	}
	if len(g.folders) >= 2000 {
		for k := range g.folders {
			delete(g.folders, k)
			break
		}
	}
	g.folders[cwd] = hit
	return hit
}

// folderIsHidden matches a folder, its project and, for a git worktree or submodule, the repository it belongs to
// (R100-B1). It clears sure when the project could not be looked up.
func (g *Gate) folderIsHidden(cwd string, sure *bool) bool {
	if g.IsHiddenCwd(cwd) {
		return true
	}
	p := g.resolver.ResolveProject(cwd)
	if p == nil {
		return false
	}
	if g.IsHiddenProject(p.Name) {
		return true
	}
	if p.Unsure {
		*sure = false
		return false
	}
	main, twin := g.resolver.MainRepo(p.Root)
	if main == "" {
		return false
	}
	if rel, err := filepath.Rel(p.Root, filepath.Clean(safe.PlainPath(cwd))); err == nil && g.IsHiddenCwd(filepath.Join(twin, rel)) {
		return true // a folder in the checkout that is hidden by its path in the repository (R101-A3)
	}
	return g.IsHiddenCwd(main) || g.IsHiddenCwd(twin)
}

// underHiddenName reports whether a folder on the way to cwd has the name of a hidden project. It decides for a cwd that
// is gone or does not answer: the repository above it cannot be found then, so its name alone must be enough (R98-A2).
// The home folder and what is above it do not count.
func (g *Gate) underHiddenName(cwd string) bool {
	parts := func(p string) []string {
		return strings.FieldsFunc(filepath.Clean(p), func(r rune) bool { return r == '/' || r == '\\' })
	}
	segs := parts(cwd)
	for _, h := range []string{g.home, g.realHome} {
		home := parts(h)
		if h != "" && len(home) > 0 && len(segs) >= len(home) && slices.Equal(segs[:len(home)], home) {
			segs = segs[len(home):]
			break
		}
	}
	return slices.ContainsFunc(segs, g.IsHiddenProject)
}
