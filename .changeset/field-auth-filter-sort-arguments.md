---
'@aws-amplify/graphql-auth-transformer': patch
'@aws-amplify/graphql-api-construct': patch
---

fix: enforce field-level read authorization on filter, key condition, search sort and subscription filter arguments

Field-level `@auth` read rules now also apply to the fields a caller names when querying, not only to the
fields returned. A request is rejected with `Unauthorized` when:

- the `filter` argument of a list, `@index` / `@primaryKey` query, sync or `@searchable` search query references
  a field the caller cannot read, at any nesting depth within `and` / `or` / `not`;
- a key condition argument of a list or `@index` / `@primaryKey` query (partition key or sort key, including a
  composite sort key) names a field the caller cannot read;
- the `filter` argument, or a key condition argument, of a relational connection field (`@hasMany`, for example
  `Dept.pats(filter: ModelPatientFilterInput)`) references a field the caller cannot read on the related model;
- the `filter` argument of a subscription (`onCreate`, `onUpdate`, `onDelete`) references a field the caller cannot read,
  because the filter is matched against the event payload and so reveals the value;
- the `sort` argument of a `@searchable` search query sorts on a field the caller cannot read. The search
  response `nextToken` encodes the sort values of the last result, so this also stops it from carrying the value.

A field is readable when a role that matched the caller can read it. For owner and group-field rules the
auth filter already limits the rows, so a field is readable only when every owner / group-field rule on the
model can read it. Aggregations on restricted fields were already blocked and are unchanged.

Upgrade note: a query that filters or sorts on a field the caller cannot read, or that uses such a field as
a key condition, now returns an `Unauthorized` error instead of running. Queries on fields without a
field-level read restriction, and models without field-level `@auth`, are unaffected. The generated resolvers change,
so the new authorization takes effect on the next deploy.
