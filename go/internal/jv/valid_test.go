package jv

import (
	"encoding/json"
	"math/rand"
	"testing"
)

func TestValidMatchesEncodingJSON(t *testing.T) {
	seeds := []string{`{"a":[1,-2.5e+3,true,false,null,"x\u00e9\n"],"b":{}}`, `[]`, `"\ud800"`, `0`, `-0.0E-0`,
		` {"k" : [ 1 , 2 ] } `, `01`, `1.`, `.5`, `{"a":1,}`, `[1,]`, `"\x"`, "\"a\tb\"", `nul`, `{"a" 1}`, `""`, "\"\xff\""}
	for _, s := range seeds {
		if Valid([]byte(s)) != json.Valid([]byte(s)) {
			t.Fatalf("Valid(%q) = %v", s, Valid([]byte(s)))
		}
	}
	alphabet := []byte("{}[]\":,0123456789-+.eEtrufalsn \\u/bx\t\naé")
	r := rand.New(rand.NewSource(7))
	for n := 0; n < 300000; n++ {
		base := []byte(seeds[r.Intn(len(seeds))])
		for k := r.Intn(4); k >= 0; k-- {
			p := r.Intn(len(base) + 1)
			switch r.Intn(3) {
			case 0:
				base = append(base[:p:p], append([]byte{alphabet[r.Intn(len(alphabet))]}, base[p:]...)...)
			case 1:
				if p < len(base) {
					base = append(base[:p:p], base[p+1:]...)
				}
			case 2:
				if p < len(base) {
					base[p] = alphabet[r.Intn(len(alphabet))]
				}
			}
		}
		if Valid(base) != json.Valid(base) {
			t.Fatalf("Valid(%q) = %v, encoding/json says %v", base, Valid(base), json.Valid(base))
		}
	}
}
