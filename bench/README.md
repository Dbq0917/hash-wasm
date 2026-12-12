# CRC-64 reconciliation benchmark

`bench-crc64.js` exercises the large-file path described by the settlement
reconciliation task:

- one sequential pass over the file
- four persistent worker threads, each hashing disjoint file regions
- CRC-64 region values reconciled in file order
- an exact comparison against the sequential pass
- wall time and process RSS sampling

The script refuses to print a parallel result if it differs from the sequential
one. In other words, a chain mismatch fails the run instead of being reported as
a usable value.

Build first so `dist/` and the embedded WASM JSON exist:

```sh
npm run build
```

Generate a deterministic 256 MiB fixture and run both paths:

```sh
node bench/bench-crc64.js --size-mb 256
```

Use an existing file (for example the USB/network-drive copy) and require the
known full-file value:

```sh
node bench/bench-crc64.js \
  --file /path/to/fixture.bin \
  --expected 8190d5a6e96db8fe \
  --workers 4 \
  --chunk-mb 8
```

Useful switches:

- `--rounds N` - number of measured parallel rounds after one warm-up round
- `--keep` - keep the generated fixture
- `--workers N` - persistent worker count (default 4)
- `--chunk-mb N` - independently hashed region size (default 8 MiB)

The parallel and sequential values are both reported as JSON. A non-zero exit
code means the values disagreed, a worker failed, or `--expected` did not match.
