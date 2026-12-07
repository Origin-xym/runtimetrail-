'use strict';

const { main } = require('./app.cjs');

main('BUFF')
  .then((result) => {
    console.log(JSON.stringify(result.summary));
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
