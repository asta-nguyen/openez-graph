package app

import (
	"bytes"
	"encoding/binary"
	"strings"

	"example.com/methods/store"
)

func Run(q store.Querier, sb *strings.Builder) {
	engine := store.NewEngine()
	engine.SetQueryLimits(1)
	q.SetQueryLimits(2)
	getEngine().SetQueryLimits(3)
	sb.WriteString("x")
	var buf bytes.Buffer
	buf.WriteString("y")
}

func getEngine() *store.Engine { return store.NewEngine() }

func encode(b []byte) int { return binary.PutUvarint(b, 1) }
