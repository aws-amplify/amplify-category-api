---
'@aws-amplify/graphql-auth-transformer': patch
'@aws-amplify/graphql-api-construct': patch
---

fix: restrict the raw-claim owner fallback to non-composite owner values

Owner-based `@auth` stores the owner as `<sub>::<username>` by default and, for
records written before that format, also accepts a stored owner value that equals
one of the caller's individual claims. That fallback no longer applies to a stored
owner value that contains the `::` delimiter, so a composite owner value is only
matched by the caller's own composite claim. The same rule applies to the owner
value supplied on create, and to the owner filter built for get, list, index,
relational and subscription resolvers.

Legacy records whose owner value has no `::` delimiter still match through the
fallback.

The generated resolvers change, so the fix takes effect on the next deploy. No
schema or data changes.
