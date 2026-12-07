package com.example.demo;

public class DemoService {

    private final DemoMapper demoMapper = new DemoMapper();

    public Object search(DemoQuery query) {
        int offset = (query.getPage() - 1) * query.getSize();
        return demoMapper.selectGames(query.getKeyword(), offset, query.getSize());
    }

    public Object toItem(Object row) {
        return row;
    }
}
