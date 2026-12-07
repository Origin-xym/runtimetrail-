import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isCglibSymbol,
  mapperStatementToSymbol,
  normalizeSymbol,
  parseSymbol,
  shortSymbol
} from '../symbols.js';

test('CGLIB 代理符号归一到同一节点', () => {
  assert.equal(
    normalizeSymbol('com.gameprice.game.controller.GameController$$SpringCGLIB$$0#list'),
    'com.gameprice.game.controller.GameController#list'
  );
  assert.equal(
    normalizeSymbol('com.gameprice.service.UserServiceImpl$$EnhancerBySpringCGLIB$$abc123#login'),
    'com.gameprice.service.UserServiceImpl#login'
  );
  assert.equal(
    normalizeSymbol('com.gameprice.game.controller.GameController$$SpringCGLIB$$0.list'),
    'com.gameprice.game.controller.GameController#list'
  );
  assert.ok(isCglibSymbol('com.foo.Bar$$SpringCGLIB$$0#m'));
});

test('parseSymbol / shortSymbol', () => {
  const parsed = parseSymbol('com.gameprice.game.service.impl.GameServiceImpl#toItem');
  assert.equal(parsed.className, 'com.gameprice.game.service.impl.GameServiceImpl');
  assert.equal(parsed.methodName, 'toItem');
  assert.equal(shortSymbol('com.gameprice.game.service.impl.GameServiceImpl#toItem'), 'GameServiceImpl#toItem');
});

test('MyBatis statement id 转 # 符号', () => {
  assert.equal(
    mapperStatementToSymbol('com.gameprice.game.mapper.GameMapper.selectAppPage'),
    'com.gameprice.game.mapper.GameMapper#selectAppPage'
  );
  assert.equal(mapperStatementToSymbol('com.foo.Mapper#find'), 'com.foo.Mapper#find');
});
