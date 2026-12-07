// Command xunji-instrument 给 Go 代码自动插桩。
//
//	xunji-instrument -dir ./internal -probe xunji-probe/xunji
//
// 只处理「参数里有 context.Context」的函数：Go 没有线程本地存储，
// 上下文必须跟着 ctx 走，硬塞全局变量会串 trace。
// 每个函数头部插入：
//
//	ctx, _xunjiSpan := xunji.Enter(ctx, "pkg#Func")
//	defer _xunjiSpan(nil)
//
// 实现是「按字节偏移插入」，除新增的两行和 import 外不动原文件。
package main

import (
	"bytes"
	"flag"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

var skipDirs = map[string]bool{
	"vendor": true, ".git": true, "testdata": true, "node_modules": true, ".idea": true,
}

type edit struct {
	off  int
	text string
}

func main() {
	dir := flag.String("dir", ".", "要插桩的目录")
	probePath := flag.String("probe", "xunji-probe/xunji", "探针包导入路径")
	dry := flag.Bool("dry", false, "只列出将要修改的文件，不写盘")
	flag.Parse()

	var files []string
	_ = filepath.Walk(*dir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if info.IsDir() {
			if skipDirs[info.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(path, ".go") && !strings.HasSuffix(path, "_test.go") {
			files = append(files, path)
		}
		return nil
	})

	totalFiles, totalFuncs := 0, 0
	for _, file := range files {
		count, err := instrumentFile(file, *probePath, *dry)
		if err != nil {
			fmt.Fprintf(os.Stderr, "skip %s: %v\n", file, err)
			continue
		}
		if count == 0 {
			continue
		}
		totalFiles++
		totalFuncs += count
		fmt.Printf("%s  +%d\n", file, count)
	}
	fmt.Printf("插桩完成：%d 个文件，%d 个函数\n", totalFiles, totalFuncs)
}

func instrumentFile(path, probePath string, dry bool) (int, error) {
	src, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	fset := token.NewFileSet()
	node, err := parser.ParseFile(fset, path, src, parser.ParseComments)
	if err != nil {
		return 0, err
	}

	pkg := node.Name.Name
	var edits []edit

	for _, decl := range node.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		ctxName := contextParam(fn)
		if ctxName == "" || alreadyInstrumented(fn) {
			continue
		}
		symbol := symbolOf(pkg, fn)
		off := fset.Position(fn.Body.Lbrace).Offset + 1
		text := "\n\t" + ctxName + `, _xunjiSpan := xunji.Enter(` + ctxName + `, ` + strconv.Quote(symbol) + ")\n\tdefer _xunjiSpan(nil)\n"
		edits = append(edits, edit{off: off, text: text})
	}

	if len(edits) == 0 {
		return 0, nil
	}
	funcCount := len(edits)

	if !hasImport(node, probePath) {
		pkgEnd := fset.Position(node.Name.End()).Offset
		nl := bytes.IndexByte(src[pkgEnd:], '\n')
		if nl < 0 {
			return 0, fmt.Errorf("package 行没有换行")
		}
		importLine := "\nimport xunji " + strconv.Quote(probePath) + "\n"
		edits = append(edits, edit{off: pkgEnd + nl + 1, text: importLine})
	}

	sort.Slice(edits, func(i, j int) bool { return edits[i].off > edits[j].off })
	out := src
	for _, e := range edits {
		var buf bytes.Buffer
		buf.Write(out[:e.off])
		buf.WriteString(e.text)
		buf.Write(out[e.off:])
		out = buf.Bytes()
	}

	if !dry {
		if err := os.WriteFile(path, out, 0o644); err != nil {
			return 0, err
		}
	}
	return funcCount, nil
}

// contextParam 找到 context.Context 参数名，找不到返回空串。
func contextParam(fn *ast.FuncDecl) string {
	if fn.Type.Params == nil {
		return ""
	}
	for _, field := range fn.Type.Params.List {
		sel, ok := field.Type.(*ast.SelectorExpr)
		if !ok {
			continue
		}
		pkgIdent, ok := sel.X.(*ast.Ident)
		if !ok || pkgIdent.Name != "context" || sel.Sel.Name != "Context" {
			continue
		}
		if len(field.Names) == 0 {
			continue
		}
		return field.Names[0].Name
	}
	return ""
}

func alreadyInstrumented(fn *ast.FuncDecl) bool {
	found := false
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		ident, ok := sel.X.(*ast.Ident)
		if ok && ident.Name == "xunji" && sel.Sel.Name == "Enter" {
			found = true
			return false
		}
		return true
	})
	return found
}

func hasImport(file *ast.File, probePath string) bool {
	for _, imp := range file.Imports {
		if strings.Trim(imp.Path.Value, `"`) == probePath {
			return true
		}
	}
	return false
}

func symbolOf(pkg string, fn *ast.FuncDecl) string {
	if fn.Recv != nil && len(fn.Recv.List) > 0 {
		if name := receiverName(fn.Recv.List[0].Type); name != "" {
			return pkg + "." + name + "#" + fn.Name.Name
		}
	}
	return pkg + "#" + fn.Name.Name
}

func receiverName(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.StarExpr:
		return receiverName(t.X)
	case *ast.Ident:
		return t.Name
	case *ast.IndexExpr:
		return receiverName(t.X)
	case *ast.IndexListExpr:
		return receiverName(t.X)
	}
	return ""
}
