# Compare token prices for a session sample

How much would the same assistant generations cost under two rate cards?
Export one session in Pi to a new file in a private directory.

```text
/session-ins json current --scope active --output session.json
```

Use `generations[]` to keep each call's model and token breakdown together.
The `models[]` summary can include standalone usage and lacks the four
token buckets. This sample leaves out tools, compactions and standalone
usage. Never add child agent totals to it.

## Try a local comparison

The following example uses Bash, jq, Node and a reviewed checkout of
[Reduce AI Costs v1.4.0](https://github.com/cheaper-inference/reduce-ai-costs/tree/v1.4.0).
Set `CLI` to the absolute path of its `bin.mjs`. Run the commands outside Pi
in the directory containing the export. Keep the export and results private.

Save these **illustrative** USD rates per million tokens as `prices.json`.
Replace the provider and model in the filter and the model ID and rates
in the snapshot to match your scenario.

```json
{
  "models": [{
    "id": "gpt-5.4-mini", "model_type": "text",
    "supported_endpoints": ["/v1/chat/completions"],
    "reference_input_per_million": 2, "reference_output_per_million": 6,
    "reference_cache_read_per_million": 0.5, "reference_cache_write_per_million": 4,
    "input_per_million": 1, "output_per_million": 3,
    "cache_read_per_million": 0.25, "cache_write_per_million": 2
  }]
}
```

The filter passes only the model ID and four disjoint counts. A missing
bucket stops the comparison. An explicit zero is valid. The empty scan
directory keeps application files out of the calculation, and `--catalog`
keeps pricing offline.

```bash
(
  set -euo pipefail
  empty=$(mktemp -d)
  trap 'rmdir "$empty"' EXIT
  jq -e --arg provider openai --arg model gpt-5.4-mini '
    [.generations[] | select(.provider == $provider and .model == $model)
     | {model, input: .usage.inputTokens, output: .usage.outputTokens,
        cache_read: .usage.cacheReadTokens, cache_write: .usage.cacheWriteTokens}]
    | if length == 0 then error("no matching generations")
      elif any(.[] | (.input, .output, .cache_read, .cache_write); . == null)
      then error("incomplete token breakdown")
      else {requests: .} end
  ' session.json | node "${CLI:?set CLI to bin.mjs}" --root "$empty" \
      --usage - --catalog prices.json --json
)
```

Check that `sampleOnly` is true and `coverage.comparedRequests` equals
`coverage.requests`. For one generation with 20 input, 8 output, 1 cache read
and 1 cache write, `totals.current` is $0.0000925 at the reference rates and
`totals.estimated` is $0.00004625 at the alternate rates. Any reasoning tokens
are already part of output.

Both totals describe the selected sample. The filter omits Pi's cost,
which can include catalog estimates, and supplies no monthly projection.
Inspector's original usage and cost remain unchanged.
