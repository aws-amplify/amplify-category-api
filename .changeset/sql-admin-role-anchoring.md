---
'@aws-amplify/graphql-auth-transformer': patch
'@aws-amplify/amplify-category-api': patch
---

fix: match admin roles on the parsed assumed-role name in SQL-backed and DynamoDB resolvers

Admin roles are now matched against the parsed caller ARN instead of searching the full ARN. A caller is admin only when its ARN is an STS assumed-role ARN (`arn:<partition>:sts::<account>:assumed-role/<RoleName>/<SessionName>`) and an admin role entry equals the role name, or `<RoleName>/<SessionName>`, exactly. SQL-backed (RDS) resolvers had matched the entry as a substring of the full ARN, and both resolver types accepted an ARN of another service that embeds `:assumed-role/<RoleName>/`.

Callers that are IAM users, or any other principal that is not an assumed role, no longer match an admin role entry. Redeploy to regenerate resolvers.

Entries that only matched as a substring of the ARN stop matching: a partial role name, a session name alone, an account ID, and an IAM user. Use the exact role name (or `<RoleName>/<SessionName>`) in the admin role entry instead.
