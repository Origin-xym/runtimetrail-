package com.example.demo;

/**
 * 循迹内置演示用的源码样本。
 * 不参与编译，只用于让静态索引把 demo 事件定位到「文件 + 行号」，
 * 方便在 VS Code 插件里演示点击跳转。
 */
public class DemoController {

    private final DemoService demoService = new DemoService();

    public Object handle(DemoQuery query) {
        return demoService.search(query);
    }
}
