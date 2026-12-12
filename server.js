// Static-only server: all downloading + ffmpeg happens in the browser.
const express = require('express');
const app = express();

app.use('/vendor', express.static('node_modules/@ffmpeg', { maxAge: '7d' }));
app.use(express.static('public'));

app.listen(process.env.PORT || 3000, () => console.log('listening'));
