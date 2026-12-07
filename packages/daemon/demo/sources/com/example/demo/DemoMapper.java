package com.example.demo;

import java.util.List;

public interface DemoMapper {

    List<Object> selectGames(String keyword, int offset, int size);
}
