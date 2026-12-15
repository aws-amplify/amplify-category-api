---
'@aws-amplify/graphql-model-transformer': patch
'@aws-amplify/graphql-transformer-interfaces': patch
'@aws-amplify/graphql-api-construct': patch
---

fix: support importing KMS-encrypted DynamoDB tables

Imported tables with server-side encryption enabled now pass import validation. Add the optional `sseEnabled` property to an `IMPORTED_AMPLIFY_TABLE` strategy to declare that the table is encrypted with KMS, so the table definition matches the existing table. It defaults to `false`.

The `defineData` and `ampx gen2-migration generate` options for this are not available yet and will follow separately, so Gen 2 backend definitions cannot set `sseEnabled` for now.
