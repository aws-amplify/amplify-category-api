---
'@aws-amplify/graphql-auth-transformer': patch
---

fix: match admin roles on the assumed-role name segment in SQL-backed resolvers

SQL-backed (RDS) auth resolvers now anchor each admin role between `:assumed-role/` and `/` in the caller ARN before passing it to `$util.authRules`, matching the DynamoDB resolvers. Redeploy to regenerate resolvers.
