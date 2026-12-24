---
'@aws-amplify/graphql-auth-transformer': patch
'@aws-amplify/graphql-api-construct': patch
---

fix: enforce field-level read authorization on filter, key condition, search sort and subscription filter arguments

Field-level `@auth` read rules now also apply to the fields a caller names when querying, not only to the fields returned.
This covers:

- the `filter` argument of list, `@index` / `@primaryKey`, sync and `@searchable` search queries, at any nesting depth
  within `and` / `or` / `not`;
- the key condition arguments of list and `@index` / `@primaryKey` queries (partition key, sort key and composite sort
  key), and the primary key arguments of `get`;
- the `filter` and sort key arguments of relational connection fields (`@hasMany`), checked against the related model's rules;
- the `filter` argument of `onCreate` / `onUpdate` / `onDelete` subscriptions, which is matched against the event payload;
- the `sort` argument of `@searchable` search queries, whose `nextToken` carries the sort values of the last result.

How a request that names a restricted field is handled:

- When a static rule that matched the caller (`public`, `private`, `groups` with a group list, `custom`, IAM) can read
  every named field, the request runs as before. The fields readable by the caller are the union over every matched rule.
- Otherwise the rows are narrowed: only the owner / `groupsField` rules that can read every named field scope the rows
  (the auth filter, key condition or subscription runtime filter), and the others are left out. The request then returns
  only rows the caller can read those fields on.
- When no rule is left, the request returns `Unauthorized`.

Upgrade note. Models without field-level `@auth`, and requests that do not name a field with field-level read rules, are
unaffected, and their generated resolvers do not change. The new behaviour takes effect on the next deploy. These shapes
change behaviour:

- Fields whose read rules differ between roles. A field counts as restricted when any read role cannot read it, which
  includes a field with no `@auth` of its own when a field-level rule on another field adds a role (for example
  `{ allow: owner, ownerField: "reviewer", operations: [read] }` on one field: the reviewer cannot read the other fields).
  A filter on such a field now returns only the rows reached through roles that can read it, instead of every row the
  caller can see. For a caller whose only matching rule cannot read the field, it now returns `Unauthorized`.
- Queries by owner on a guarded owner field next to a broader static read rule, for example:

  ```graphql
  type Task @model @auth(rules: [{ allow: owner }, { allow: private, operations: [read] }]) {
    id: ID!
    content: String
    owner: String @index(name: "byOwner", queryField: "tasksByOwner") @auth(rules: [{ allow: owner, operations: [read, delete] }])
  }
  ```

  `tasksByOwner(owner: <own value>)` and `listTasks(filter: { owner: { eq: <own value> } })` keep working for the owner and
  return the caller's own tasks. The same queries with another user's value no longer return that user's tasks:
  `tasksByOwner` returns `Unauthorized` and `listTasks` returns only the caller's own tasks. Clients that send such filters
  by default (DataStore sync expressions and subscription filters, Gen 2 `observeQuery`) get the same narrowing.

- A restricted field whose name is also a filter operator (`size`, `in`, `eq`, `contains`, `between`, ...) is matched only
  where field names appear in the filter, to a nesting depth of 10. A filter nested deeper than that is rejected when the
  model has such a field.

Release type: this is shipped as a patch because it closes a read-authorization gap: a caller could learn the value of a
field they are not allowed to read by filtering, sorting or keying on it. There is no opt-out setting.
