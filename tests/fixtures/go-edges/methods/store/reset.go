package store

func (e *Engine) Reset() { e.flushPendingWrites() }

func flushAll(engines []*Engine) {
	for _, e := range engines {
		e.flushPendingWrites()
	}
}
