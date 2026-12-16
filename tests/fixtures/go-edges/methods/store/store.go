package store

import "bytes"

// Engine methods are reached through values whose type the source shows in
// different ways: a constructor result, an interface, a call result.
type Engine struct {
	buf *bytes.Buffer
}

func NewEngine() *Engine { return &Engine{buf: &bytes.Buffer{}} }

func (e *Engine) SetQueryLimits(n int) {}

func (e *Engine) flushPendingWrites() {}

// WriteString shares its name with bytes.Buffer.WriteString; calls on a
// Buffer must not land here.
func (e *Engine) WriteString(s string) { e.buf.WriteString(s) }

// PutUvarint shares its name with encoding/binary.PutUvarint.
func (e *Engine) PutUvarint(b []byte, v uint64) int { return 0 }

type Querier interface {
	SetQueryLimits(n int)
}
