// Cheerio-select 2 and css-select 5 still import node predicates from domutils 3.
// domutils 4 moved these exports to domhandler.
const { isTag, isCDATA, isText, isComment, isDirective, isDocument, hasChildren } = require('domhandler');
module.exports = { ...require('domutils-modern'), isTag, isCDATA, isText, isComment, isDirective, isDocument, hasChildren };
