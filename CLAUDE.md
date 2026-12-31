# CLAUDE.md

## Git 提交身份

这个仓库的每个提交，包括 merge、rebase、cherry-pick 产生的提交，都必须用仓库所有者的身份。第一次提交前先在本地仓库里设置：

```bash
git config user.name "leoch627"
git config user.email "67500557+leoch627@users.noreply.github.com"
```

- 不要用 `x <x@x>`、`test@test.com` 这类占位身份。GitHub 按邮箱认人，随手编的邮箱可能正好是陌生人的，提交就会算到他头上（`ad36a91` 就是这样）。
- 不要把工具的默认身份留作作者或提交者。要注明工具，写在 `Co-Authored-By:` 里。

每次推送前检查一遍，只应出现上面的身份，或由 GitHub 网页合并产生的提交者 `noreply@github.com`：

```bash
git log origin/main..HEAD --format='%h %an <%ae> | %cn <%ce>'
```
