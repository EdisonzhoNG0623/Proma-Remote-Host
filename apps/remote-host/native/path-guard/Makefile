CC ?= cc
CFLAGS ?= -std=c11 -O2 -Wall -Wextra -Werror -D_FORTIFY_SOURCE=2 -fstack-protector-strong
LDFLAGS ?= -Wl,-z,relro,-z,now

.PHONY: all clean test
all: proma-path-guard

proma-path-guard: proma_path_guard.c
	$(CC) $(CFLAGS) $< -o $@ $(LDFLAGS)

test: proma-path-guard
	./integration-test.sh ./proma-path-guard

clean:
	rm -f proma-path-guard
