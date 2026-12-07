package main

import (
	"context"
	"fmt"

	xunji "xunji-probe/xunji"
)

func load(ctx context.Context, platform string) []int {
	ctx, _xunjiSpan := xunji.Enter(ctx, "main#load")
	defer _xunjiSpan(nil)

	if platform == "BUFF" {
		return []int{12, 30, 18}
	}
	return []int{13, 31, 19}
}

func summarize(ctx context.Context, platform string) int {
	ctx, _xunjiSpan := xunji.Enter(ctx, "main#summarize")
	defer _xunjiSpan(nil)

	rows := load(ctx, platform)
	total := 0
	for _, v := range rows {
		total += v
	}
	return total
}

func main() {
	defer xunji.Exit()
	fmt.Println(summarize(context.Background(), "BUFF"))
}
