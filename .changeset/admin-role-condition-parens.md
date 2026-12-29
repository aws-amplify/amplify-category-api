---
'@aws-amplify/graphql-auth-transformer': patch
---

fix: parenthesize the admin role match in the generated resolver condition so the auth and unauth role exclusions apply to every admin role entry regardless of evaluation order
