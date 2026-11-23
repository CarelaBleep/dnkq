const express = require('express');

const app = express();
const PORT = process.env.PORT || 3000;

// Serve the application files.
app.use(express.static(__dirname));

app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});