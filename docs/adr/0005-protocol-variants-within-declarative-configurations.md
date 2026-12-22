# Keep model variants within declarative protocol configurations

> [ADR 0038](0038-unified-model-api.md) applies at cutover. Migrated calls bind capabilities to deployments and retain variants for encoding.

CainFlow will represent provider-model differences as model-ID-selected Protocol variants within one Declarative protocol configuration, rather than duplicating compatibility formats or requiring a node-level mode switch. A protocol may explicitly opt into case-insensitive comparison when a provider varies only the capitalization of an otherwise identical model ID; the declared variant ID remains canonical in the outgoing request, while punctuation changes, wildcards, and nearest-match inference remain forbidden. This keeps provider behavior portable as one configuration while allowing a model's encoding, media rules, and constraints to be selected from the already-authoritative model ID; complex transport remains behind a Transport adapter.
