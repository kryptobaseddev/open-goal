#!/usr/bin/env node
import { createRequire } from "node:module";
var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// node_modules/yaml/dist/nodes/identity.js
var require_identity = __commonJS(function(exports) {
  var ALIAS = Symbol.for("yaml.alias");
  var DOC = Symbol.for("yaml.document");
  var MAP = Symbol.for("yaml.map");
  var PAIR = Symbol.for("yaml.pair");
  var SCALAR = Symbol.for("yaml.scalar");
  var SEQ = Symbol.for("yaml.seq");
  var NODE_TYPE = Symbol.for("yaml.node.type");
  var isAlias = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === ALIAS;
  var isDocument = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === DOC;
  var isMap = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === MAP;
  var isPair = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === PAIR;
  var isScalar = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === SCALAR;
  var isSeq = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === SEQ;
  function isCollection(node) {
    if (node && typeof node === "object")
      switch (node[NODE_TYPE]) {
        case MAP:
        case SEQ:
          return true;
      }
    return false;
  }
  function isNode(node) {
    if (node && typeof node === "object")
      switch (node[NODE_TYPE]) {
        case ALIAS:
        case MAP:
        case SCALAR:
        case SEQ:
          return true;
      }
    return false;
  }
  var hasAnchor = (node) => (isScalar(node) || isCollection(node)) && !!node.anchor;
  exports.ALIAS = ALIAS;
  exports.DOC = DOC;
  exports.MAP = MAP;
  exports.NODE_TYPE = NODE_TYPE;
  exports.PAIR = PAIR;
  exports.SCALAR = SCALAR;
  exports.SEQ = SEQ;
  exports.hasAnchor = hasAnchor;
  exports.isAlias = isAlias;
  exports.isCollection = isCollection;
  exports.isDocument = isDocument;
  exports.isMap = isMap;
  exports.isNode = isNode;
  exports.isPair = isPair;
  exports.isScalar = isScalar;
  exports.isSeq = isSeq;
});

// node_modules/yaml/dist/visit.js
var require_visit = __commonJS(function(exports) {
  var identity = require_identity();
  var BREAK = Symbol("break visit");
  var SKIP = Symbol("skip children");
  var REMOVE = Symbol("remove node");
  function visit(node, visitor) {
    const visitor_ = initVisitor(visitor);
    if (identity.isDocument(node)) {
      const cd = visit_(null, node.contents, visitor_, Object.freeze([node]));
      if (cd === REMOVE)
        node.contents = null;
    } else
      visit_(null, node, visitor_, Object.freeze([]));
  }
  visit.BREAK = BREAK;
  visit.SKIP = SKIP;
  visit.REMOVE = REMOVE;
  function visit_(key, node, visitor, path) {
    const ctrl = callVisitor(key, node, visitor, path);
    if (identity.isNode(ctrl) || identity.isPair(ctrl)) {
      replaceNode(key, path, ctrl);
      return visit_(key, ctrl, visitor, path);
    }
    if (typeof ctrl !== "symbol") {
      if (identity.isCollection(node)) {
        path = Object.freeze(path.concat(node));
        for (let i = 0;i < node.items.length; ++i) {
          const ci = visit_(i, node.items[i], visitor, path);
          if (typeof ci === "number")
            i = ci - 1;
          else if (ci === BREAK)
            return BREAK;
          else if (ci === REMOVE) {
            node.items.splice(i, 1);
            i -= 1;
          }
        }
      } else if (identity.isPair(node)) {
        path = Object.freeze(path.concat(node));
        const ck = visit_("key", node.key, visitor, path);
        if (ck === BREAK)
          return BREAK;
        else if (ck === REMOVE)
          node.key = null;
        const cv = visit_("value", node.value, visitor, path);
        if (cv === BREAK)
          return BREAK;
        else if (cv === REMOVE)
          node.value = null;
      }
    }
    return ctrl;
  }
  async function visitAsync(node, visitor) {
    const visitor_ = initVisitor(visitor);
    if (identity.isDocument(node)) {
      const cd = await visitAsync_(null, node.contents, visitor_, Object.freeze([node]));
      if (cd === REMOVE)
        node.contents = null;
    } else
      await visitAsync_(null, node, visitor_, Object.freeze([]));
  }
  visitAsync.BREAK = BREAK;
  visitAsync.SKIP = SKIP;
  visitAsync.REMOVE = REMOVE;
  async function visitAsync_(key, node, visitor, path) {
    const ctrl = await callVisitor(key, node, visitor, path);
    if (identity.isNode(ctrl) || identity.isPair(ctrl)) {
      replaceNode(key, path, ctrl);
      return visitAsync_(key, ctrl, visitor, path);
    }
    if (typeof ctrl !== "symbol") {
      if (identity.isCollection(node)) {
        path = Object.freeze(path.concat(node));
        for (let i = 0;i < node.items.length; ++i) {
          const ci = await visitAsync_(i, node.items[i], visitor, path);
          if (typeof ci === "number")
            i = ci - 1;
          else if (ci === BREAK)
            return BREAK;
          else if (ci === REMOVE) {
            node.items.splice(i, 1);
            i -= 1;
          }
        }
      } else if (identity.isPair(node)) {
        path = Object.freeze(path.concat(node));
        const ck = await visitAsync_("key", node.key, visitor, path);
        if (ck === BREAK)
          return BREAK;
        else if (ck === REMOVE)
          node.key = null;
        const cv = await visitAsync_("value", node.value, visitor, path);
        if (cv === BREAK)
          return BREAK;
        else if (cv === REMOVE)
          node.value = null;
      }
    }
    return ctrl;
  }
  function initVisitor(visitor) {
    if (typeof visitor === "object" && (visitor.Collection || visitor.Node || visitor.Value)) {
      return Object.assign({
        Alias: visitor.Node,
        Map: visitor.Node,
        Scalar: visitor.Node,
        Seq: visitor.Node
      }, visitor.Value && {
        Map: visitor.Value,
        Scalar: visitor.Value,
        Seq: visitor.Value
      }, visitor.Collection && {
        Map: visitor.Collection,
        Seq: visitor.Collection
      }, visitor);
    }
    return visitor;
  }
  function callVisitor(key, node, visitor, path) {
    if (typeof visitor === "function")
      return visitor(key, node, path);
    if (identity.isMap(node))
      return visitor.Map?.(key, node, path);
    if (identity.isSeq(node))
      return visitor.Seq?.(key, node, path);
    if (identity.isPair(node))
      return visitor.Pair?.(key, node, path);
    if (identity.isScalar(node))
      return visitor.Scalar?.(key, node, path);
    if (identity.isAlias(node))
      return visitor.Alias?.(key, node, path);
    return;
  }
  function replaceNode(key, path, node) {
    const parent = path[path.length - 1];
    if (identity.isCollection(parent)) {
      parent.items[key] = node;
    } else if (identity.isPair(parent)) {
      if (key === "key")
        parent.key = node;
      else
        parent.value = node;
    } else if (identity.isDocument(parent)) {
      parent.contents = node;
    } else {
      const pt = identity.isAlias(parent) ? "alias" : "scalar";
      throw new Error(`Cannot replace node with ${pt} parent`);
    }
  }
  exports.visit = visit;
  exports.visitAsync = visitAsync;
});

// node_modules/yaml/dist/doc/directives.js
var require_directives = __commonJS(function(exports) {
  var identity = require_identity();
  var visit = require_visit();
  var escapeChars = {
    "!": "%21",
    ",": "%2C",
    "[": "%5B",
    "]": "%5D",
    "{": "%7B",
    "}": "%7D"
  };
  var escapeTagName = (tn) => tn.replace(/[!,[\]{}]/g, (ch) => escapeChars[ch]);

  class Directives {
    constructor(yaml, tags) {
      this.docStart = null;
      this.docEnd = false;
      this.yaml = Object.assign({}, Directives.defaultYaml, yaml);
      this.tags = Object.assign({}, Directives.defaultTags, tags);
    }
    clone() {
      const copy = new Directives(this.yaml, this.tags);
      copy.docStart = this.docStart;
      return copy;
    }
    atDocument() {
      const res = new Directives(this.yaml, this.tags);
      switch (this.yaml.version) {
        case "1.1":
          this.atNextDocument = true;
          break;
        case "1.2":
          this.atNextDocument = false;
          this.yaml = {
            explicit: Directives.defaultYaml.explicit,
            version: "1.2"
          };
          this.tags = Object.assign({}, Directives.defaultTags);
          break;
      }
      return res;
    }
    add(line, onError) {
      if (this.atNextDocument) {
        this.yaml = { explicit: Directives.defaultYaml.explicit, version: "1.1" };
        this.tags = Object.assign({}, Directives.defaultTags);
        this.atNextDocument = false;
      }
      const parts = line.trim().split(/[ \t]+/);
      const name = parts.shift();
      switch (name) {
        case "%TAG": {
          if (parts.length !== 2) {
            onError(0, "%TAG directive should contain exactly two parts");
            if (parts.length < 2)
              return false;
          }
          const [handle, prefix] = parts;
          this.tags[handle] = prefix;
          return true;
        }
        case "%YAML": {
          this.yaml.explicit = true;
          if (parts.length !== 1) {
            onError(0, "%YAML directive should contain exactly one part");
            return false;
          }
          const [version] = parts;
          if (version === "1.1" || version === "1.2") {
            this.yaml.version = version;
            return true;
          } else {
            const isValid = /^\d+\.\d+$/.test(version);
            onError(6, `Unsupported YAML version ${version}`, isValid);
            return false;
          }
        }
        default:
          onError(0, `Unknown directive ${name}`, true);
          return false;
      }
    }
    tagName(source, onError) {
      if (source === "!")
        return "!";
      if (source[0] !== "!") {
        onError(`Not a valid tag: ${source}`);
        return null;
      }
      if (source[1] === "<") {
        const verbatim = source.slice(2, -1);
        if (verbatim === "!" || verbatim === "!!") {
          onError(`Verbatim tags aren't resolved, so ${source} is invalid.`);
          return null;
        }
        if (source[source.length - 1] !== ">")
          onError("Verbatim tags must end with a >");
        return verbatim;
      }
      const [, handle, suffix] = source.match(/^(.*!)([^!]*)$/s);
      if (!suffix)
        onError(`The ${source} tag has no suffix`);
      const prefix = this.tags[handle];
      if (prefix) {
        try {
          return prefix + decodeURIComponent(suffix);
        } catch (error) {
          onError(String(error));
          return null;
        }
      }
      if (handle === "!")
        return source;
      onError(`Could not resolve tag: ${source}`);
      return null;
    }
    tagString(tag) {
      for (const [handle, prefix] of Object.entries(this.tags)) {
        if (tag.startsWith(prefix))
          return handle + escapeTagName(tag.substring(prefix.length));
      }
      return tag[0] === "!" ? tag : `!<${tag}>`;
    }
    toString(doc) {
      const lines = this.yaml.explicit ? [`%YAML ${this.yaml.version || "1.2"}`] : [];
      const tagEntries = Object.entries(this.tags);
      let tagNames;
      if (doc && tagEntries.length > 0 && identity.isNode(doc.contents)) {
        const tags = {};
        visit.visit(doc.contents, (_key, node) => {
          if (identity.isNode(node) && node.tag)
            tags[node.tag] = true;
        });
        tagNames = Object.keys(tags);
      } else
        tagNames = [];
      for (const [handle, prefix] of tagEntries) {
        if (handle === "!!" && prefix === "tag:yaml.org,2002:")
          continue;
        if (!doc || tagNames.some((tn) => tn.startsWith(prefix)))
          lines.push(`%TAG ${handle} ${prefix}`);
      }
      return lines.join(`
`);
    }
  }
  Directives.defaultYaml = { explicit: false, version: "1.2" };
  Directives.defaultTags = { "!!": "tag:yaml.org,2002:" };
  exports.Directives = Directives;
});

// node_modules/yaml/dist/doc/anchors.js
var require_anchors = __commonJS(function(exports) {
  var identity = require_identity();
  var visit = require_visit();
  function anchorIsValid(anchor) {
    if (/[\x00-\x19\s,[\]{}]/.test(anchor)) {
      const sa = JSON.stringify(anchor);
      const msg = `Anchor must not contain whitespace or control characters: ${sa}`;
      throw new Error(msg);
    }
    return true;
  }
  function anchorNames(root) {
    const anchors = new Set;
    visit.visit(root, {
      Value(_key, node) {
        if (node.anchor)
          anchors.add(node.anchor);
      }
    });
    return anchors;
  }
  function findNewAnchor(prefix, exclude) {
    for (let i = 1;; ++i) {
      const name = `${prefix}${i}`;
      if (!exclude.has(name))
        return name;
    }
  }
  function createNodeAnchors(doc, prefix) {
    const aliasObjects = [];
    const sourceObjects = new Map;
    let prevAnchors = null;
    return {
      onAnchor: (source) => {
        aliasObjects.push(source);
        prevAnchors ?? (prevAnchors = anchorNames(doc));
        const anchor = findNewAnchor(prefix, prevAnchors);
        prevAnchors.add(anchor);
        return anchor;
      },
      setAnchors: () => {
        for (const source of aliasObjects) {
          const ref = sourceObjects.get(source);
          if (typeof ref === "object" && ref.anchor && (identity.isScalar(ref.node) || identity.isCollection(ref.node))) {
            ref.node.anchor = ref.anchor;
          } else {
            const error = new Error("Failed to resolve repeated object (this should not happen)");
            error.source = source;
            throw error;
          }
        }
      },
      sourceObjects
    };
  }
  exports.anchorIsValid = anchorIsValid;
  exports.anchorNames = anchorNames;
  exports.createNodeAnchors = createNodeAnchors;
  exports.findNewAnchor = findNewAnchor;
});

// node_modules/yaml/dist/doc/applyReviver.js
var require_applyReviver = __commonJS(function(exports) {
  function applyReviver(reviver, obj, key, val) {
    if (val && typeof val === "object") {
      if (Array.isArray(val)) {
        for (let i = 0, len = val.length;i < len; ++i) {
          const v0 = val[i];
          const v1 = applyReviver(reviver, val, String(i), v0);
          if (v1 === undefined)
            delete val[i];
          else if (v1 !== v0)
            val[i] = v1;
        }
      } else if (val instanceof Map) {
        for (const k of Array.from(val.keys())) {
          const v0 = val.get(k);
          const v1 = applyReviver(reviver, val, k, v0);
          if (v1 === undefined)
            val.delete(k);
          else if (v1 !== v0)
            val.set(k, v1);
        }
      } else if (val instanceof Set) {
        for (const v0 of Array.from(val)) {
          const v1 = applyReviver(reviver, val, v0, v0);
          if (v1 === undefined)
            val.delete(v0);
          else if (v1 !== v0) {
            val.delete(v0);
            val.add(v1);
          }
        }
      } else {
        for (const [k, v0] of Object.entries(val)) {
          const v1 = applyReviver(reviver, val, k, v0);
          if (v1 === undefined)
            delete val[k];
          else if (v1 !== v0)
            val[k] = v1;
        }
      }
    }
    return reviver.call(obj, key, val);
  }
  exports.applyReviver = applyReviver;
});

// node_modules/yaml/dist/nodes/toJS.js
var require_toJS = __commonJS(function(exports) {
  var identity = require_identity();
  function toJS(value, arg, ctx) {
    if (Array.isArray(value))
      return value.map((v, i) => toJS(v, String(i), ctx));
    if (value && typeof value.toJSON === "function") {
      if (!ctx || !identity.hasAnchor(value))
        return value.toJSON(arg, ctx);
      const data = { aliasCount: 0, count: 1, res: undefined };
      ctx.anchors.set(value, data);
      ctx.onCreate = (res) => {
        data.res = res;
        delete ctx.onCreate;
      };
      const res = value.toJSON(arg, ctx);
      if (ctx.onCreate)
        ctx.onCreate(res);
      return res;
    }
    if (typeof value === "bigint" && !ctx?.keep)
      return Number(value);
    return value;
  }
  exports.toJS = toJS;
});

// node_modules/yaml/dist/nodes/Node.js
var require_Node = __commonJS(function(exports) {
  var applyReviver = require_applyReviver();
  var identity = require_identity();
  var toJS = require_toJS();

  class NodeBase {
    constructor(type) {
      Object.defineProperty(this, identity.NODE_TYPE, { value: type });
    }
    clone() {
      const copy = Object.create(Object.getPrototypeOf(this), Object.getOwnPropertyDescriptors(this));
      if (this.range)
        copy.range = this.range.slice();
      return copy;
    }
    toJS(doc, { mapAsMap, maxAliasCount, onAnchor, reviver } = {}) {
      if (!identity.isDocument(doc))
        throw new TypeError("A document argument is required");
      const ctx = {
        anchors: new Map,
        doc,
        keep: true,
        mapAsMap: mapAsMap === true,
        mapKeyWarned: false,
        maxAliasCount: typeof maxAliasCount === "number" ? maxAliasCount : 100
      };
      const res = toJS.toJS(this, "", ctx);
      if (typeof onAnchor === "function")
        for (const { count, res } of ctx.anchors.values())
          onAnchor(res, count);
      return typeof reviver === "function" ? applyReviver.applyReviver(reviver, { "": res }, "", res) : res;
    }
  }
  exports.NodeBase = NodeBase;
});

// node_modules/yaml/dist/nodes/Alias.js
var require_Alias = __commonJS(function(exports) {
  var anchors = require_anchors();
  var visit = require_visit();
  var identity = require_identity();
  var Node = require_Node();
  var toJS = require_toJS();

  class Alias extends Node.NodeBase {
    constructor(source) {
      super(identity.ALIAS);
      this.source = source;
      Object.defineProperty(this, "tag", {
        set() {
          throw new Error("Alias nodes cannot have tags");
        }
      });
    }
    resolve(doc, ctx) {
      let nodes;
      if (ctx?.aliasResolveCache) {
        nodes = ctx.aliasResolveCache;
      } else {
        nodes = [];
        visit.visit(doc, {
          Node: (_key, node) => {
            if (identity.isAlias(node) || identity.hasAnchor(node))
              nodes.push(node);
          }
        });
        if (ctx)
          ctx.aliasResolveCache = nodes;
      }
      let found = undefined;
      for (const node of nodes) {
        if (node === this)
          break;
        if (node.anchor === this.source)
          found = node;
      }
      return found;
    }
    toJSON(_arg, ctx) {
      if (!ctx)
        return { source: this.source };
      const { anchors, doc, maxAliasCount } = ctx;
      const source = this.resolve(doc, ctx);
      if (!source) {
        const msg = `Unresolved alias (the anchor must be set before the alias): ${this.source}`;
        throw new ReferenceError(msg);
      }
      let data = anchors.get(source);
      if (!data) {
        toJS.toJS(source, null, ctx);
        data = anchors.get(source);
      }
      if (!data || data.res === undefined) {
        const msg = "This should not happen: Alias anchor was not resolved?";
        throw new ReferenceError(msg);
      }
      if (maxAliasCount >= 0) {
        data.count += 1;
        if (data.aliasCount === 0)
          data.aliasCount = getAliasCount(doc, source, anchors);
        if (data.count * data.aliasCount > maxAliasCount) {
          const msg = "Excessive alias count indicates a resource exhaustion attack";
          throw new ReferenceError(msg);
        }
      }
      return data.res;
    }
    toString(ctx, _onComment, _onChompKeep) {
      const src = `*${this.source}`;
      if (ctx) {
        anchors.anchorIsValid(this.source);
        if (ctx.options.verifyAliasOrder && !ctx.anchors.has(this.source)) {
          const msg = `Unresolved alias (the anchor must be set before the alias): ${this.source}`;
          throw new Error(msg);
        }
        if (ctx.implicitKey)
          return `${src} `;
      }
      return src;
    }
  }
  function getAliasCount(doc, node, anchors) {
    if (identity.isAlias(node)) {
      const source = node.resolve(doc);
      const anchor = anchors && source && anchors.get(source);
      return anchor ? anchor.count * anchor.aliasCount : 0;
    } else if (identity.isCollection(node)) {
      let count = 0;
      for (const item of node.items) {
        const c = getAliasCount(doc, item, anchors);
        if (c > count)
          count = c;
      }
      return count;
    } else if (identity.isPair(node)) {
      const kc = getAliasCount(doc, node.key, anchors);
      const vc = getAliasCount(doc, node.value, anchors);
      return Math.max(kc, vc);
    }
    return 1;
  }
  exports.Alias = Alias;
});

// node_modules/yaml/dist/nodes/Scalar.js
var require_Scalar = __commonJS(function(exports) {
  var identity = require_identity();
  var Node = require_Node();
  var toJS = require_toJS();
  var isScalarValue = (value) => !value || typeof value !== "function" && typeof value !== "object";

  class Scalar extends Node.NodeBase {
    constructor(value) {
      super(identity.SCALAR);
      this.value = value;
    }
    toJSON(arg, ctx) {
      return ctx?.keep ? this.value : toJS.toJS(this.value, arg, ctx);
    }
    toString() {
      return String(this.value);
    }
  }
  Scalar.BLOCK_FOLDED = "BLOCK_FOLDED";
  Scalar.BLOCK_LITERAL = "BLOCK_LITERAL";
  Scalar.PLAIN = "PLAIN";
  Scalar.QUOTE_DOUBLE = "QUOTE_DOUBLE";
  Scalar.QUOTE_SINGLE = "QUOTE_SINGLE";
  exports.Scalar = Scalar;
  exports.isScalarValue = isScalarValue;
});

// node_modules/yaml/dist/doc/createNode.js
var require_createNode = __commonJS(function(exports) {
  var Alias = require_Alias();
  var identity = require_identity();
  var Scalar = require_Scalar();
  var defaultTagPrefix = "tag:yaml.org,2002:";
  function findTagObject(value, tagName, tags) {
    if (tagName) {
      const match = tags.filter((t) => t.tag === tagName);
      const tagObj = match.find((t) => !t.format) ?? match[0];
      if (!tagObj)
        throw new Error(`Tag ${tagName} not found`);
      return tagObj;
    }
    return tags.find((t) => t.identify?.(value) && !t.format);
  }
  function createNode(value, tagName, ctx) {
    if (identity.isDocument(value))
      value = value.contents;
    if (identity.isNode(value))
      return value;
    if (identity.isPair(value)) {
      const map = ctx.schema[identity.MAP].createNode?.(ctx.schema, null, ctx);
      map.items.push(value);
      return map;
    }
    if (value instanceof String || value instanceof Number || value instanceof Boolean || typeof BigInt !== "undefined" && value instanceof BigInt) {
      value = value.valueOf();
    }
    const { aliasDuplicateObjects, onAnchor, onTagObj, schema, sourceObjects } = ctx;
    let ref = undefined;
    if (aliasDuplicateObjects && value && typeof value === "object") {
      ref = sourceObjects.get(value);
      if (ref) {
        ref.anchor ?? (ref.anchor = onAnchor(value));
        return new Alias.Alias(ref.anchor);
      } else {
        ref = { anchor: null, node: null };
        sourceObjects.set(value, ref);
      }
    }
    if (tagName?.startsWith("!!"))
      tagName = defaultTagPrefix + tagName.slice(2);
    let tagObj = findTagObject(value, tagName, schema.tags);
    if (!tagObj) {
      if (value && typeof value.toJSON === "function") {
        value = value.toJSON();
      }
      if (!value || typeof value !== "object") {
        const node = new Scalar.Scalar(value);
        if (ref)
          ref.node = node;
        return node;
      }
      tagObj = value instanceof Map ? schema[identity.MAP] : (Symbol.iterator in Object(value)) ? schema[identity.SEQ] : schema[identity.MAP];
    }
    if (onTagObj) {
      onTagObj(tagObj);
      delete ctx.onTagObj;
    }
    const node = tagObj?.createNode ? tagObj.createNode(ctx.schema, value, ctx) : typeof tagObj?.nodeClass?.from === "function" ? tagObj.nodeClass.from(ctx.schema, value, ctx) : new Scalar.Scalar(value);
    if (tagName)
      node.tag = tagName;
    else if (!tagObj.default)
      node.tag = tagObj.tag;
    if (ref)
      ref.node = node;
    return node;
  }
  exports.createNode = createNode;
});

// node_modules/yaml/dist/nodes/Collection.js
var require_Collection = __commonJS(function(exports) {
  var createNode = require_createNode();
  var identity = require_identity();
  var Node = require_Node();
  function collectionFromPath(schema, path, value) {
    let v = value;
    for (let i = path.length - 1;i >= 0; --i) {
      const k = path[i];
      if (typeof k === "number" && Number.isInteger(k) && k >= 0) {
        const a = [];
        a[k] = v;
        v = a;
      } else {
        v = new Map([[k, v]]);
      }
    }
    return createNode.createNode(v, undefined, {
      aliasDuplicateObjects: false,
      keepUndefined: false,
      onAnchor: () => {
        throw new Error("This should not happen, please report a bug.");
      },
      schema,
      sourceObjects: new Map
    });
  }
  var isEmptyPath = (path) => path == null || typeof path === "object" && !!path[Symbol.iterator]().next().done;

  class Collection extends Node.NodeBase {
    constructor(type, schema) {
      super(type);
      Object.defineProperty(this, "schema", {
        value: schema,
        configurable: true,
        enumerable: false,
        writable: true
      });
    }
    clone(schema) {
      const copy = Object.create(Object.getPrototypeOf(this), Object.getOwnPropertyDescriptors(this));
      if (schema)
        copy.schema = schema;
      copy.items = copy.items.map((it) => identity.isNode(it) || identity.isPair(it) ? it.clone(schema) : it);
      if (this.range)
        copy.range = this.range.slice();
      return copy;
    }
    addIn(path, value) {
      if (isEmptyPath(path))
        this.add(value);
      else {
        const [key, ...rest] = path;
        const node = this.get(key, true);
        if (identity.isCollection(node))
          node.addIn(rest, value);
        else if (node === undefined && this.schema)
          this.set(key, collectionFromPath(this.schema, rest, value));
        else
          throw new Error(`Expected YAML collection at ${key}. Remaining path: ${rest}`);
      }
    }
    deleteIn(path) {
      const [key, ...rest] = path;
      if (rest.length === 0)
        return this.delete(key);
      const node = this.get(key, true);
      if (identity.isCollection(node))
        return node.deleteIn(rest);
      else
        throw new Error(`Expected YAML collection at ${key}. Remaining path: ${rest}`);
    }
    getIn(path, keepScalar) {
      const [key, ...rest] = path;
      const node = this.get(key, true);
      if (rest.length === 0)
        return !keepScalar && identity.isScalar(node) ? node.value : node;
      else
        return identity.isCollection(node) ? node.getIn(rest, keepScalar) : undefined;
    }
    hasAllNullValues(allowScalar) {
      return this.items.every((node) => {
        if (!identity.isPair(node))
          return false;
        const n = node.value;
        return n == null || allowScalar && identity.isScalar(n) && n.value == null && !n.commentBefore && !n.comment && !n.tag;
      });
    }
    hasIn(path) {
      const [key, ...rest] = path;
      if (rest.length === 0)
        return this.has(key);
      const node = this.get(key, true);
      return identity.isCollection(node) ? node.hasIn(rest) : false;
    }
    setIn(path, value) {
      const [key, ...rest] = path;
      if (rest.length === 0) {
        this.set(key, value);
      } else {
        const node = this.get(key, true);
        if (identity.isCollection(node))
          node.setIn(rest, value);
        else if (node === undefined && this.schema)
          this.set(key, collectionFromPath(this.schema, rest, value));
        else
          throw new Error(`Expected YAML collection at ${key}. Remaining path: ${rest}`);
      }
    }
  }
  exports.Collection = Collection;
  exports.collectionFromPath = collectionFromPath;
  exports.isEmptyPath = isEmptyPath;
});

// node_modules/yaml/dist/stringify/stringifyComment.js
var require_stringifyComment = __commonJS(function(exports) {
  var stringifyComment = (str) => str.replace(/^(?!$)(?: $)?/gm, "#");
  function indentComment(comment, indent) {
    if (/^\n+$/.test(comment))
      return comment.substring(1);
    return indent ? comment.replace(/^(?! *$)/gm, indent) : comment;
  }
  var lineComment = (str, indent, comment) => str.endsWith(`
`) ? indentComment(comment, indent) : comment.includes(`
`) ? `
` + indentComment(comment, indent) : (str.endsWith(" ") ? "" : " ") + comment;
  exports.indentComment = indentComment;
  exports.lineComment = lineComment;
  exports.stringifyComment = stringifyComment;
});

// node_modules/yaml/dist/stringify/foldFlowLines.js
var require_foldFlowLines = __commonJS(function(exports) {
  var FOLD_FLOW = "flow";
  var FOLD_BLOCK = "block";
  var FOLD_QUOTED = "quoted";
  function foldFlowLines(text, indent, mode = "flow", { indentAtStart, lineWidth = 80, minContentWidth = 20, onFold, onOverflow } = {}) {
    if (!lineWidth || lineWidth < 0)
      return text;
    if (lineWidth < minContentWidth)
      minContentWidth = 0;
    const endStep = Math.max(1 + minContentWidth, 1 + lineWidth - indent.length);
    if (text.length <= endStep)
      return text;
    const folds = [];
    const escapedFolds = {};
    let end = lineWidth - indent.length;
    if (typeof indentAtStart === "number") {
      if (indentAtStart > lineWidth - Math.max(2, minContentWidth))
        folds.push(0);
      else
        end = lineWidth - indentAtStart;
    }
    let split = undefined;
    let prev = undefined;
    let overflow = false;
    let i = -1;
    let escStart = -1;
    let escEnd = -1;
    if (mode === FOLD_BLOCK) {
      i = consumeMoreIndentedLines(text, i, indent.length);
      if (i !== -1)
        end = i + endStep;
    }
    for (let ch;ch = text[i += 1]; ) {
      if (mode === FOLD_QUOTED && ch === "\\") {
        escStart = i;
        switch (text[i + 1]) {
          case "x":
            i += 3;
            break;
          case "u":
            i += 5;
            break;
          case "U":
            i += 9;
            break;
          default:
            i += 1;
        }
        escEnd = i;
      }
      if (ch === `
`) {
        if (mode === FOLD_BLOCK)
          i = consumeMoreIndentedLines(text, i, indent.length);
        end = i + indent.length + endStep;
        split = undefined;
      } else {
        if (ch === " " && prev && prev !== " " && prev !== `
` && prev !== "\t") {
          const next = text[i + 1];
          if (next && next !== " " && next !== `
` && next !== "\t")
            split = i;
        }
        if (i >= end) {
          if (split) {
            folds.push(split);
            end = split + endStep;
            split = undefined;
          } else if (mode === FOLD_QUOTED) {
            while (prev === " " || prev === "\t") {
              prev = ch;
              ch = text[i += 1];
              overflow = true;
            }
            const j = i > escEnd + 1 ? i - 2 : escStart - 1;
            if (escapedFolds[j])
              return text;
            folds.push(j);
            escapedFolds[j] = true;
            end = j + endStep;
            split = undefined;
          } else {
            overflow = true;
          }
        }
      }
      prev = ch;
    }
    if (overflow && onOverflow)
      onOverflow();
    if (folds.length === 0)
      return text;
    if (onFold)
      onFold();
    let res = text.slice(0, folds[0]);
    for (let i = 0;i < folds.length; ++i) {
      const fold = folds[i];
      const end = folds[i + 1] || text.length;
      if (fold === 0)
        res = `
${indent}${text.slice(0, end)}`;
      else {
        if (mode === FOLD_QUOTED && escapedFolds[fold])
          res += `${text[fold]}\\`;
        res += `
${indent}${text.slice(fold + 1, end)}`;
      }
    }
    return res;
  }
  function consumeMoreIndentedLines(text, i, indent) {
    let end = i;
    let start = i + 1;
    let ch = text[start];
    while (ch === " " || ch === "\t") {
      if (i < start + indent) {
        ch = text[++i];
      } else {
        do {
          ch = text[++i];
        } while (ch && ch !== `
`);
        end = i;
        start = i + 1;
        ch = text[start];
      }
    }
    return end;
  }
  exports.FOLD_BLOCK = FOLD_BLOCK;
  exports.FOLD_FLOW = FOLD_FLOW;
  exports.FOLD_QUOTED = FOLD_QUOTED;
  exports.foldFlowLines = foldFlowLines;
});

// node_modules/yaml/dist/stringify/stringifyString.js
var require_stringifyString = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  var foldFlowLines = require_foldFlowLines();
  var getFoldOptions = (ctx, isBlock) => ({
    indentAtStart: isBlock ? ctx.indent.length : ctx.indentAtStart,
    lineWidth: ctx.options.lineWidth,
    minContentWidth: ctx.options.minContentWidth
  });
  var containsDocumentMarker = (str) => /^(%|---|\.\.\.)/m.test(str);
  function lineLengthOverLimit(str, lineWidth, indentLength) {
    if (!lineWidth || lineWidth < 0)
      return false;
    const limit = lineWidth - indentLength;
    const strLen = str.length;
    if (strLen <= limit)
      return false;
    for (let i = 0, start = 0;i < strLen; ++i) {
      if (str[i] === `
`) {
        if (i - start > limit)
          return true;
        start = i + 1;
        if (strLen - start <= limit)
          return false;
      }
    }
    return true;
  }
  function doubleQuotedString(value, ctx) {
    const json = JSON.stringify(value);
    if (ctx.options.doubleQuotedAsJSON)
      return json;
    const { implicitKey } = ctx;
    const minMultiLineLength = ctx.options.doubleQuotedMinMultiLineLength;
    const indent = ctx.indent || (containsDocumentMarker(value) ? "  " : "");
    let str = "";
    let start = 0;
    for (let i = 0, ch = json[i];ch; ch = json[++i]) {
      if (ch === " " && json[i + 1] === "\\" && json[i + 2] === "n") {
        str += json.slice(start, i) + "\\ ";
        i += 1;
        start = i;
        ch = "\\";
      }
      if (ch === "\\")
        switch (json[i + 1]) {
          case "u":
            {
              str += json.slice(start, i);
              const code = json.substr(i + 2, 4);
              switch (code) {
                case "0000":
                  str += "\\0";
                  break;
                case "0007":
                  str += "\\a";
                  break;
                case "000b":
                  str += "\\v";
                  break;
                case "001b":
                  str += "\\e";
                  break;
                case "0085":
                  str += "\\N";
                  break;
                case "00a0":
                  str += "\\_";
                  break;
                case "2028":
                  str += "\\L";
                  break;
                case "2029":
                  str += "\\P";
                  break;
                default:
                  if (code.substr(0, 2) === "00")
                    str += "\\x" + code.substr(2);
                  else
                    str += json.substr(i, 6);
              }
              i += 5;
              start = i + 1;
            }
            break;
          case "n":
            if (implicitKey || json[i + 2] === '"' || json.length < minMultiLineLength) {
              i += 1;
            } else {
              str += json.slice(start, i) + `

`;
              while (json[i + 2] === "\\" && json[i + 3] === "n" && json[i + 4] !== '"') {
                str += `
`;
                i += 2;
              }
              str += indent;
              if (json[i + 2] === " ")
                str += "\\";
              i += 1;
              start = i + 1;
            }
            break;
          default:
            i += 1;
        }
    }
    str = start ? str + json.slice(start) : json;
    return implicitKey ? str : foldFlowLines.foldFlowLines(str, indent, foldFlowLines.FOLD_QUOTED, getFoldOptions(ctx, false));
  }
  function singleQuotedString(value, ctx) {
    if (ctx.options.singleQuote === false || ctx.implicitKey && value.includes(`
`) || /[ \t]\n|\n[ \t]/.test(value))
      return doubleQuotedString(value, ctx);
    const indent = ctx.indent || (containsDocumentMarker(value) ? "  " : "");
    const res = "'" + value.replace(/'/g, "''").replace(/\n+/g, `$&
${indent}`) + "'";
    return ctx.implicitKey ? res : foldFlowLines.foldFlowLines(res, indent, foldFlowLines.FOLD_FLOW, getFoldOptions(ctx, false));
  }
  function quotedString(value, ctx) {
    const { singleQuote } = ctx.options;
    let qs;
    if (singleQuote === false)
      qs = doubleQuotedString;
    else {
      const hasDouble = value.includes('"');
      const hasSingle = value.includes("'");
      if (hasDouble && !hasSingle)
        qs = singleQuotedString;
      else if (hasSingle && !hasDouble)
        qs = doubleQuotedString;
      else
        qs = singleQuote ? singleQuotedString : doubleQuotedString;
    }
    return qs(value, ctx);
  }
  var blockEndNewlines;
  try {
    blockEndNewlines = new RegExp(`(^|(?<!
))
+(?!
|$)`, "g");
  } catch {
    blockEndNewlines = /\n+(?!\n|$)/g;
  }
  function blockString({ comment, type, value }, ctx, onComment, onChompKeep) {
    const { blockQuote, commentString, lineWidth } = ctx.options;
    if (!blockQuote || /\n[\t ]+$/.test(value)) {
      return quotedString(value, ctx);
    }
    const indent = ctx.indent || (ctx.forceBlockIndent || containsDocumentMarker(value) ? "  " : "");
    const literal = blockQuote === "literal" ? true : blockQuote === "folded" || type === Scalar.Scalar.BLOCK_FOLDED ? false : type === Scalar.Scalar.BLOCK_LITERAL ? true : !lineLengthOverLimit(value, lineWidth, indent.length);
    if (!value)
      return literal ? `|
` : `>
`;
    let chomp;
    let endStart;
    for (endStart = value.length;endStart > 0; --endStart) {
      const ch = value[endStart - 1];
      if (ch !== `
` && ch !== "\t" && ch !== " ")
        break;
    }
    let end = value.substring(endStart);
    const endNlPos = end.indexOf(`
`);
    if (endNlPos === -1) {
      chomp = "-";
    } else if (value === end || endNlPos !== end.length - 1) {
      chomp = "+";
      if (onChompKeep)
        onChompKeep();
    } else {
      chomp = "";
    }
    if (end) {
      value = value.slice(0, -end.length);
      if (end[end.length - 1] === `
`)
        end = end.slice(0, -1);
      end = end.replace(blockEndNewlines, `$&${indent}`);
    }
    let startWithSpace = false;
    let startEnd;
    let startNlPos = -1;
    for (startEnd = 0;startEnd < value.length; ++startEnd) {
      const ch = value[startEnd];
      if (ch === " ")
        startWithSpace = true;
      else if (ch === `
`)
        startNlPos = startEnd;
      else
        break;
    }
    let start = value.substring(0, startNlPos < startEnd ? startNlPos + 1 : startEnd);
    if (start) {
      value = value.substring(start.length);
      start = start.replace(/\n+/g, `$&${indent}`);
    }
    const indentSize = indent ? "2" : "1";
    let header = (startWithSpace ? indentSize : "") + chomp;
    if (comment) {
      header += " " + commentString(comment.replace(/ ?[\r\n]+/g, " "));
      if (onComment)
        onComment();
    }
    if (!literal) {
      const foldedValue = value.replace(/\n+/g, `
$&`).replace(/(?:^|\n)([\t ].*)(?:([\n\t ]*)\n(?![\n\t ]))?/g, "$1$2").replace(/\n+/g, `$&${indent}`);
      let literalFallback = false;
      const foldOptions = getFoldOptions(ctx, true);
      if (blockQuote !== "folded" && type !== Scalar.Scalar.BLOCK_FOLDED) {
        foldOptions.onOverflow = () => {
          literalFallback = true;
        };
      }
      const body = foldFlowLines.foldFlowLines(`${start}${foldedValue}${end}`, indent, foldFlowLines.FOLD_BLOCK, foldOptions);
      if (!literalFallback)
        return `>${header}
${indent}${body}`;
    }
    value = value.replace(/\n+/g, `$&${indent}`);
    return `|${header}
${indent}${start}${value}${end}`;
  }
  function plainString(item, ctx, onComment, onChompKeep) {
    const { type, value } = item;
    const { actualString, implicitKey, indent, indentStep, inFlow } = ctx;
    if (implicitKey && value.includes(`
`) || inFlow && /[[\]{},]/.test(value)) {
      return quotedString(value, ctx);
    }
    if (/^[\n\t ,[\]{}#&*!|>'"%@`]|^[?-]$|^[?-][ \t]|[\n:][ \t]|[ \t]\n|[\n\t ]#|[\n\t :]$/.test(value)) {
      return implicitKey || inFlow || !value.includes(`
`) ? quotedString(value, ctx) : blockString(item, ctx, onComment, onChompKeep);
    }
    if (!implicitKey && !inFlow && type !== Scalar.Scalar.PLAIN && value.includes(`
`)) {
      return blockString(item, ctx, onComment, onChompKeep);
    }
    if (containsDocumentMarker(value)) {
      if (indent === "") {
        ctx.forceBlockIndent = true;
        return blockString(item, ctx, onComment, onChompKeep);
      } else if (implicitKey && indent === indentStep) {
        return quotedString(value, ctx);
      }
    }
    const str = value.replace(/\n+/g, `$&
${indent}`);
    if (actualString) {
      const test = (tag) => tag.default && tag.tag !== "tag:yaml.org,2002:str" && tag.test?.test(str);
      const { compat, tags } = ctx.doc.schema;
      if (tags.some(test) || compat?.some(test))
        return quotedString(value, ctx);
    }
    return implicitKey ? str : foldFlowLines.foldFlowLines(str, indent, foldFlowLines.FOLD_FLOW, getFoldOptions(ctx, false));
  }
  function stringifyString(item, ctx, onComment, onChompKeep) {
    const { implicitKey, inFlow } = ctx;
    const ss = typeof item.value === "string" ? item : Object.assign({}, item, { value: String(item.value) });
    let { type } = item;
    if (type !== Scalar.Scalar.QUOTE_DOUBLE) {
      if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\u{D800}-\u{DFFF}]/u.test(ss.value))
        type = Scalar.Scalar.QUOTE_DOUBLE;
    }
    const _stringify = (_type) => {
      switch (_type) {
        case Scalar.Scalar.BLOCK_FOLDED:
        case Scalar.Scalar.BLOCK_LITERAL:
          return implicitKey || inFlow ? quotedString(ss.value, ctx) : blockString(ss, ctx, onComment, onChompKeep);
        case Scalar.Scalar.QUOTE_DOUBLE:
          return doubleQuotedString(ss.value, ctx);
        case Scalar.Scalar.QUOTE_SINGLE:
          return singleQuotedString(ss.value, ctx);
        case Scalar.Scalar.PLAIN:
          return plainString(ss, ctx, onComment, onChompKeep);
        default:
          return null;
      }
    };
    let res = _stringify(type);
    if (res === null) {
      const { defaultKeyType, defaultStringType } = ctx.options;
      const t = implicitKey && defaultKeyType || defaultStringType;
      res = _stringify(t);
      if (res === null)
        throw new Error(`Unsupported default string type ${t}`);
    }
    return res;
  }
  exports.stringifyString = stringifyString;
});

// node_modules/yaml/dist/stringify/stringify.js
var require_stringify = __commonJS(function(exports) {
  var anchors = require_anchors();
  var identity = require_identity();
  var stringifyComment = require_stringifyComment();
  var stringifyString = require_stringifyString();
  function createStringifyContext(doc, options) {
    const opt = Object.assign({
      blockQuote: true,
      commentString: stringifyComment.stringifyComment,
      defaultKeyType: null,
      defaultStringType: "PLAIN",
      directives: null,
      doubleQuotedAsJSON: false,
      doubleQuotedMinMultiLineLength: 40,
      falseStr: "false",
      flowCollectionPadding: true,
      indentSeq: true,
      lineWidth: 80,
      minContentWidth: 20,
      nullStr: "null",
      simpleKeys: false,
      singleQuote: null,
      trueStr: "true",
      verifyAliasOrder: true
    }, doc.schema.toStringOptions, options);
    let inFlow;
    switch (opt.collectionStyle) {
      case "block":
        inFlow = false;
        break;
      case "flow":
        inFlow = true;
        break;
      default:
        inFlow = null;
    }
    return {
      anchors: new Set,
      doc,
      flowCollectionPadding: opt.flowCollectionPadding ? " " : "",
      indent: "",
      indentStep: typeof opt.indent === "number" ? " ".repeat(opt.indent) : "  ",
      inFlow,
      options: opt
    };
  }
  function getTagObject(tags, item) {
    if (item.tag) {
      const match = tags.filter((t) => t.tag === item.tag);
      if (match.length > 0)
        return match.find((t) => t.format === item.format) ?? match[0];
    }
    let tagObj = undefined;
    let obj;
    if (identity.isScalar(item)) {
      obj = item.value;
      let match = tags.filter((t) => t.identify?.(obj));
      if (match.length > 1) {
        const testMatch = match.filter((t) => t.test);
        if (testMatch.length > 0)
          match = testMatch;
      }
      tagObj = match.find((t) => t.format === item.format) ?? match.find((t) => !t.format);
    } else {
      obj = item;
      tagObj = tags.find((t) => t.nodeClass && obj instanceof t.nodeClass);
    }
    if (!tagObj) {
      const name = obj?.constructor?.name ?? (obj === null ? "null" : typeof obj);
      throw new Error(`Tag not resolved for ${name} value`);
    }
    return tagObj;
  }
  function stringifyProps(node, tagObj, { anchors: anchors$1, doc }) {
    if (!doc.directives)
      return "";
    const props = [];
    const anchor = (identity.isScalar(node) || identity.isCollection(node)) && node.anchor;
    if (anchor && anchors.anchorIsValid(anchor)) {
      anchors$1.add(anchor);
      props.push(`&${anchor}`);
    }
    const tag = node.tag ?? (tagObj.default ? null : tagObj.tag);
    if (tag)
      props.push(doc.directives.tagString(tag));
    return props.join(" ");
  }
  function stringify(item, ctx, onComment, onChompKeep) {
    if (identity.isPair(item))
      return item.toString(ctx, onComment, onChompKeep);
    if (identity.isAlias(item)) {
      if (ctx.doc.directives)
        return item.toString(ctx);
      if (ctx.resolvedAliases?.has(item)) {
        throw new TypeError(`Cannot stringify circular structure without alias nodes`);
      } else {
        if (ctx.resolvedAliases)
          ctx.resolvedAliases.add(item);
        else
          ctx.resolvedAliases = new Set([item]);
        item = item.resolve(ctx.doc);
      }
    }
    let tagObj = undefined;
    const node = identity.isNode(item) ? item : ctx.doc.createNode(item, { onTagObj: (o) => tagObj = o });
    tagObj ?? (tagObj = getTagObject(ctx.doc.schema.tags, node));
    const props = stringifyProps(node, tagObj, ctx);
    if (props.length > 0)
      ctx.indentAtStart = (ctx.indentAtStart ?? 0) + props.length + 1;
    const str = typeof tagObj.stringify === "function" ? tagObj.stringify(node, ctx, onComment, onChompKeep) : identity.isScalar(node) ? stringifyString.stringifyString(node, ctx, onComment, onChompKeep) : node.toString(ctx, onComment, onChompKeep);
    if (!props)
      return str;
    return identity.isScalar(node) || str[0] === "{" || str[0] === "[" ? `${props} ${str}` : `${props}
${ctx.indent}${str}`;
  }
  exports.createStringifyContext = createStringifyContext;
  exports.stringify = stringify;
});

// node_modules/yaml/dist/stringify/stringifyPair.js
var require_stringifyPair = __commonJS(function(exports) {
  var identity = require_identity();
  var Scalar = require_Scalar();
  var stringify = require_stringify();
  var stringifyComment = require_stringifyComment();
  function stringifyPair({ key, value }, ctx, onComment, onChompKeep) {
    const { allNullValues, doc, indent, indentStep, options: { commentString, indentSeq, simpleKeys } } = ctx;
    let keyComment = identity.isNode(key) && key.comment || null;
    if (simpleKeys) {
      if (keyComment) {
        throw new Error("With simple keys, key nodes cannot have comments");
      }
      if (identity.isCollection(key) || !identity.isNode(key) && typeof key === "object") {
        const msg = "With simple keys, collection cannot be used as a key value";
        throw new Error(msg);
      }
    }
    let explicitKey = !simpleKeys && (!key || keyComment && value == null && !ctx.inFlow || identity.isCollection(key) || (identity.isScalar(key) ? key.type === Scalar.Scalar.BLOCK_FOLDED || key.type === Scalar.Scalar.BLOCK_LITERAL : typeof key === "object"));
    ctx = Object.assign({}, ctx, {
      allNullValues: false,
      implicitKey: !explicitKey && (simpleKeys || !allNullValues),
      indent: indent + indentStep
    });
    let keyCommentDone = false;
    let chompKeep = false;
    let str = stringify.stringify(key, ctx, () => keyCommentDone = true, () => chompKeep = true);
    if (!explicitKey && !ctx.inFlow && str.length > 1024) {
      if (simpleKeys)
        throw new Error("With simple keys, single line scalar must not span more than 1024 characters");
      explicitKey = true;
    }
    if (ctx.inFlow) {
      if (allNullValues || value == null) {
        if (keyCommentDone && onComment)
          onComment();
        return str === "" ? "?" : explicitKey ? `? ${str}` : str;
      }
    } else if (allNullValues && !simpleKeys || value == null && explicitKey) {
      str = `? ${str}`;
      if (keyComment && !keyCommentDone) {
        str += stringifyComment.lineComment(str, ctx.indent, commentString(keyComment));
      } else if (chompKeep && onChompKeep)
        onChompKeep();
      return str;
    }
    if (keyCommentDone)
      keyComment = null;
    if (explicitKey) {
      if (keyComment)
        str += stringifyComment.lineComment(str, ctx.indent, commentString(keyComment));
      str = `? ${str}
${indent}:`;
    } else {
      str = `${str}:`;
      if (keyComment)
        str += stringifyComment.lineComment(str, ctx.indent, commentString(keyComment));
    }
    let vsb, vcb, valueComment;
    if (identity.isNode(value)) {
      vsb = !!value.spaceBefore;
      vcb = value.commentBefore;
      valueComment = value.comment;
    } else {
      vsb = false;
      vcb = null;
      valueComment = null;
      if (value && typeof value === "object")
        value = doc.createNode(value);
    }
    ctx.implicitKey = false;
    if (!explicitKey && !keyComment && identity.isScalar(value))
      ctx.indentAtStart = str.length + 1;
    chompKeep = false;
    if (!indentSeq && indentStep.length >= 2 && !ctx.inFlow && !explicitKey && identity.isSeq(value) && !value.flow && !value.tag && !value.anchor) {
      ctx.indent = ctx.indent.substring(2);
    }
    let valueCommentDone = false;
    const valueStr = stringify.stringify(value, ctx, () => valueCommentDone = true, () => chompKeep = true);
    let ws = " ";
    if (keyComment || vsb || vcb) {
      ws = vsb ? `
` : "";
      if (vcb) {
        const cs = commentString(vcb);
        ws += `
${stringifyComment.indentComment(cs, ctx.indent)}`;
      }
      if (valueStr === "" && !ctx.inFlow) {
        if (ws === `
`)
          ws = `

`;
      } else {
        ws += `
${ctx.indent}`;
      }
    } else if (!explicitKey && identity.isCollection(value)) {
      const vs0 = valueStr[0];
      const nl0 = valueStr.indexOf(`
`);
      const hasNewline = nl0 !== -1;
      const flow = ctx.inFlow ?? value.flow ?? value.items.length === 0;
      if (hasNewline || !flow) {
        let hasPropsLine = false;
        if (hasNewline && (vs0 === "&" || vs0 === "!")) {
          let sp0 = valueStr.indexOf(" ");
          if (vs0 === "&" && sp0 !== -1 && sp0 < nl0 && valueStr[sp0 + 1] === "!") {
            sp0 = valueStr.indexOf(" ", sp0 + 1);
          }
          if (sp0 === -1 || nl0 < sp0)
            hasPropsLine = true;
        }
        if (!hasPropsLine)
          ws = `
${ctx.indent}`;
      }
    } else if (valueStr === "" || valueStr[0] === `
`) {
      ws = "";
    }
    str += ws + valueStr;
    if (ctx.inFlow) {
      if (valueCommentDone && onComment)
        onComment();
    } else if (valueComment && !valueCommentDone) {
      str += stringifyComment.lineComment(str, ctx.indent, commentString(valueComment));
    } else if (chompKeep && onChompKeep) {
      onChompKeep();
    }
    return str;
  }
  exports.stringifyPair = stringifyPair;
});

// node_modules/yaml/dist/log.js
var require_log = __commonJS(function(exports) {
  var node_process = __require("process");
  function debug(logLevel, ...messages) {
    if (logLevel === "debug")
      console.log(...messages);
  }
  function warn(logLevel, warning) {
    if (logLevel === "debug" || logLevel === "warn") {
      if (typeof node_process.emitWarning === "function")
        node_process.emitWarning(warning);
      else
        console.warn(warning);
    }
  }
  exports.debug = debug;
  exports.warn = warn;
});

// node_modules/yaml/dist/schema/yaml-1.1/merge.js
var require_merge = __commonJS(function(exports) {
  var identity = require_identity();
  var Scalar = require_Scalar();
  var MERGE_KEY = "<<";
  var merge = {
    identify: (value) => value === MERGE_KEY || typeof value === "symbol" && value.description === MERGE_KEY,
    default: "key",
    tag: "tag:yaml.org,2002:merge",
    test: /^<<$/,
    resolve: () => Object.assign(new Scalar.Scalar(Symbol(MERGE_KEY)), {
      addToJSMap: addMergeToJSMap
    }),
    stringify: () => MERGE_KEY
  };
  var isMergeKey = (ctx, key) => (merge.identify(key) || identity.isScalar(key) && (!key.type || key.type === Scalar.Scalar.PLAIN) && merge.identify(key.value)) && ctx?.doc.schema.tags.some((tag) => tag.tag === merge.tag && tag.default);
  function addMergeToJSMap(ctx, map, value) {
    value = ctx && identity.isAlias(value) ? value.resolve(ctx.doc) : value;
    if (identity.isSeq(value))
      for (const it of value.items)
        mergeValue(ctx, map, it);
    else if (Array.isArray(value))
      for (const it of value)
        mergeValue(ctx, map, it);
    else
      mergeValue(ctx, map, value);
  }
  function mergeValue(ctx, map, value) {
    const source = ctx && identity.isAlias(value) ? value.resolve(ctx.doc) : value;
    if (!identity.isMap(source))
      throw new Error("Merge sources must be maps or map aliases");
    const srcMap = source.toJSON(null, ctx, Map);
    for (const [key, value] of srcMap) {
      if (map instanceof Map) {
        if (!map.has(key))
          map.set(key, value);
      } else if (map instanceof Set) {
        map.add(key);
      } else if (!Object.prototype.hasOwnProperty.call(map, key)) {
        Object.defineProperty(map, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true
        });
      }
    }
    return map;
  }
  exports.addMergeToJSMap = addMergeToJSMap;
  exports.isMergeKey = isMergeKey;
  exports.merge = merge;
});

// node_modules/yaml/dist/nodes/addPairToJSMap.js
var require_addPairToJSMap = __commonJS(function(exports) {
  var log = require_log();
  var merge = require_merge();
  var stringify = require_stringify();
  var identity = require_identity();
  var toJS = require_toJS();
  function addPairToJSMap(ctx, map, { key, value }) {
    if (identity.isNode(key) && key.addToJSMap)
      key.addToJSMap(ctx, map, value);
    else if (merge.isMergeKey(ctx, key))
      merge.addMergeToJSMap(ctx, map, value);
    else {
      const jsKey = toJS.toJS(key, "", ctx);
      if (map instanceof Map) {
        map.set(jsKey, toJS.toJS(value, jsKey, ctx));
      } else if (map instanceof Set) {
        map.add(jsKey);
      } else {
        const stringKey = stringifyKey(key, jsKey, ctx);
        const jsValue = toJS.toJS(value, stringKey, ctx);
        if (stringKey in map)
          Object.defineProperty(map, stringKey, {
            value: jsValue,
            writable: true,
            enumerable: true,
            configurable: true
          });
        else
          map[stringKey] = jsValue;
      }
    }
    return map;
  }
  function stringifyKey(key, jsKey, ctx) {
    if (jsKey === null)
      return "";
    if (typeof jsKey !== "object")
      return String(jsKey);
    if (identity.isNode(key) && ctx?.doc) {
      const strCtx = stringify.createStringifyContext(ctx.doc, {});
      strCtx.anchors = new Set;
      for (const node of ctx.anchors.keys())
        strCtx.anchors.add(node.anchor);
      strCtx.inFlow = true;
      strCtx.inStringifyKey = true;
      const strKey = key.toString(strCtx);
      if (!ctx.mapKeyWarned) {
        let jsonStr = JSON.stringify(strKey);
        if (jsonStr.length > 40)
          jsonStr = jsonStr.substring(0, 36) + '..."';
        log.warn(ctx.doc.options.logLevel, `Keys with collection values will be stringified due to JS Object restrictions: ${jsonStr}. Set mapAsMap: true to use object keys.`);
        ctx.mapKeyWarned = true;
      }
      return strKey;
    }
    return JSON.stringify(jsKey);
  }
  exports.addPairToJSMap = addPairToJSMap;
});

// node_modules/yaml/dist/nodes/Pair.js
var require_Pair = __commonJS(function(exports) {
  var createNode = require_createNode();
  var stringifyPair = require_stringifyPair();
  var addPairToJSMap = require_addPairToJSMap();
  var identity = require_identity();
  function createPair(key, value, ctx) {
    const k = createNode.createNode(key, undefined, ctx);
    const v = createNode.createNode(value, undefined, ctx);
    return new Pair(k, v);
  }

  class Pair {
    constructor(key, value = null) {
      Object.defineProperty(this, identity.NODE_TYPE, { value: identity.PAIR });
      this.key = key;
      this.value = value;
    }
    clone(schema) {
      let { key, value } = this;
      if (identity.isNode(key))
        key = key.clone(schema);
      if (identity.isNode(value))
        value = value.clone(schema);
      return new Pair(key, value);
    }
    toJSON(_, ctx) {
      const pair = ctx?.mapAsMap ? new Map : {};
      return addPairToJSMap.addPairToJSMap(ctx, pair, this);
    }
    toString(ctx, onComment, onChompKeep) {
      return ctx?.doc ? stringifyPair.stringifyPair(this, ctx, onComment, onChompKeep) : JSON.stringify(this);
    }
  }
  exports.Pair = Pair;
  exports.createPair = createPair;
});

// node_modules/yaml/dist/stringify/stringifyCollection.js
var require_stringifyCollection = __commonJS(function(exports) {
  var identity = require_identity();
  var stringify = require_stringify();
  var stringifyComment = require_stringifyComment();
  function stringifyCollection(collection, ctx, options) {
    const flow = ctx.inFlow ?? collection.flow;
    const stringify = flow ? stringifyFlowCollection : stringifyBlockCollection;
    return stringify(collection, ctx, options);
  }
  function stringifyBlockCollection({ comment, items }, ctx, { blockItemPrefix, flowChars, itemIndent, onChompKeep, onComment }) {
    const { indent, options: { commentString } } = ctx;
    const itemCtx = Object.assign({}, ctx, { indent: itemIndent, type: null });
    let chompKeep = false;
    const lines = [];
    for (let i = 0;i < items.length; ++i) {
      const item = items[i];
      let comment = null;
      if (identity.isNode(item)) {
        if (!chompKeep && item.spaceBefore)
          lines.push("");
        addCommentBefore(ctx, lines, item.commentBefore, chompKeep);
        if (item.comment)
          comment = item.comment;
      } else if (identity.isPair(item)) {
        const ik = identity.isNode(item.key) ? item.key : null;
        if (ik) {
          if (!chompKeep && ik.spaceBefore)
            lines.push("");
          addCommentBefore(ctx, lines, ik.commentBefore, chompKeep);
        }
      }
      chompKeep = false;
      let str = stringify.stringify(item, itemCtx, () => comment = null, () => chompKeep = true);
      if (comment)
        str += stringifyComment.lineComment(str, itemIndent, commentString(comment));
      if (chompKeep && comment)
        chompKeep = false;
      lines.push(blockItemPrefix + str);
    }
    let str;
    if (lines.length === 0) {
      str = flowChars.start + flowChars.end;
    } else {
      str = lines[0];
      for (let i = 1;i < lines.length; ++i) {
        const line = lines[i];
        str += line ? `
${indent}${line}` : `
`;
      }
    }
    if (comment) {
      str += `
` + stringifyComment.indentComment(commentString(comment), indent);
      if (onComment)
        onComment();
    } else if (chompKeep && onChompKeep)
      onChompKeep();
    return str;
  }
  function stringifyFlowCollection({ items }, ctx, { flowChars, itemIndent }) {
    const { indent, indentStep, flowCollectionPadding: fcPadding, options: { commentString } } = ctx;
    itemIndent += indentStep;
    const itemCtx = Object.assign({}, ctx, {
      indent: itemIndent,
      inFlow: true,
      type: null
    });
    let reqNewline = false;
    let linesAtValue = 0;
    const lines = [];
    for (let i = 0;i < items.length; ++i) {
      const item = items[i];
      let comment = null;
      if (identity.isNode(item)) {
        if (item.spaceBefore)
          lines.push("");
        addCommentBefore(ctx, lines, item.commentBefore, false);
        if (item.comment)
          comment = item.comment;
      } else if (identity.isPair(item)) {
        const ik = identity.isNode(item.key) ? item.key : null;
        if (ik) {
          if (ik.spaceBefore)
            lines.push("");
          addCommentBefore(ctx, lines, ik.commentBefore, false);
          if (ik.comment)
            reqNewline = true;
        }
        const iv = identity.isNode(item.value) ? item.value : null;
        if (iv) {
          if (iv.comment)
            comment = iv.comment;
          if (iv.commentBefore)
            reqNewline = true;
        } else if (item.value == null && ik?.comment) {
          comment = ik.comment;
        }
      }
      if (comment)
        reqNewline = true;
      let str = stringify.stringify(item, itemCtx, () => comment = null);
      if (i < items.length - 1)
        str += ",";
      if (comment)
        str += stringifyComment.lineComment(str, itemIndent, commentString(comment));
      if (!reqNewline && (lines.length > linesAtValue || str.includes(`
`)))
        reqNewline = true;
      lines.push(str);
      linesAtValue = lines.length;
    }
    const { start, end } = flowChars;
    if (lines.length === 0) {
      return start + end;
    } else {
      if (!reqNewline) {
        const len = lines.reduce((sum, line) => sum + line.length + 2, 2);
        reqNewline = ctx.options.lineWidth > 0 && len > ctx.options.lineWidth;
      }
      if (reqNewline) {
        let str = start;
        for (const line of lines)
          str += line ? `
${indentStep}${indent}${line}` : `
`;
        return `${str}
${indent}${end}`;
      } else {
        return `${start}${fcPadding}${lines.join(" ")}${fcPadding}${end}`;
      }
    }
  }
  function addCommentBefore({ indent, options: { commentString } }, lines, comment, chompKeep) {
    if (comment && chompKeep)
      comment = comment.replace(/^\n+/, "");
    if (comment) {
      const ic = stringifyComment.indentComment(commentString(comment), indent);
      lines.push(ic.trimStart());
    }
  }
  exports.stringifyCollection = stringifyCollection;
});

// node_modules/yaml/dist/nodes/YAMLMap.js
var require_YAMLMap = __commonJS(function(exports) {
  var stringifyCollection = require_stringifyCollection();
  var addPairToJSMap = require_addPairToJSMap();
  var Collection = require_Collection();
  var identity = require_identity();
  var Pair = require_Pair();
  var Scalar = require_Scalar();
  function findPair(items, key) {
    const k = identity.isScalar(key) ? key.value : key;
    for (const it of items) {
      if (identity.isPair(it)) {
        if (it.key === key || it.key === k)
          return it;
        if (identity.isScalar(it.key) && it.key.value === k)
          return it;
      }
    }
    return;
  }

  class YAMLMap extends Collection.Collection {
    static get tagName() {
      return "tag:yaml.org,2002:map";
    }
    constructor(schema) {
      super(identity.MAP, schema);
      this.items = [];
    }
    static from(schema, obj, ctx) {
      const { keepUndefined, replacer } = ctx;
      const map = new this(schema);
      const add = (key, value) => {
        if (typeof replacer === "function")
          value = replacer.call(obj, key, value);
        else if (Array.isArray(replacer) && !replacer.includes(key))
          return;
        if (value !== undefined || keepUndefined)
          map.items.push(Pair.createPair(key, value, ctx));
      };
      if (obj instanceof Map) {
        for (const [key, value] of obj)
          add(key, value);
      } else if (obj && typeof obj === "object") {
        for (const key of Object.keys(obj))
          add(key, obj[key]);
      }
      if (typeof schema.sortMapEntries === "function") {
        map.items.sort(schema.sortMapEntries);
      }
      return map;
    }
    add(pair, overwrite) {
      let _pair;
      if (identity.isPair(pair))
        _pair = pair;
      else if (!pair || typeof pair !== "object" || !("key" in pair)) {
        _pair = new Pair.Pair(pair, pair?.value);
      } else
        _pair = new Pair.Pair(pair.key, pair.value);
      const prev = findPair(this.items, _pair.key);
      const sortEntries = this.schema?.sortMapEntries;
      if (prev) {
        if (!overwrite)
          throw new Error(`Key ${_pair.key} already set`);
        if (identity.isScalar(prev.value) && Scalar.isScalarValue(_pair.value))
          prev.value.value = _pair.value;
        else
          prev.value = _pair.value;
      } else if (sortEntries) {
        const i = this.items.findIndex((item) => sortEntries(_pair, item) < 0);
        if (i === -1)
          this.items.push(_pair);
        else
          this.items.splice(i, 0, _pair);
      } else {
        this.items.push(_pair);
      }
    }
    delete(key) {
      const it = findPair(this.items, key);
      if (!it)
        return false;
      const del = this.items.splice(this.items.indexOf(it), 1);
      return del.length > 0;
    }
    get(key, keepScalar) {
      const it = findPair(this.items, key);
      const node = it?.value;
      return (!keepScalar && identity.isScalar(node) ? node.value : node) ?? undefined;
    }
    has(key) {
      return !!findPair(this.items, key);
    }
    set(key, value) {
      this.add(new Pair.Pair(key, value), true);
    }
    toJSON(_, ctx, Type) {
      const map = Type ? new Type : ctx?.mapAsMap ? new Map : {};
      if (ctx?.onCreate)
        ctx.onCreate(map);
      for (const item of this.items)
        addPairToJSMap.addPairToJSMap(ctx, map, item);
      return map;
    }
    toString(ctx, onComment, onChompKeep) {
      if (!ctx)
        return JSON.stringify(this);
      for (const item of this.items) {
        if (!identity.isPair(item))
          throw new Error(`Map items must all be pairs; found ${JSON.stringify(item)} instead`);
      }
      if (!ctx.allNullValues && this.hasAllNullValues(false))
        ctx = Object.assign({}, ctx, { allNullValues: true });
      return stringifyCollection.stringifyCollection(this, ctx, {
        blockItemPrefix: "",
        flowChars: { start: "{", end: "}" },
        itemIndent: ctx.indent || "",
        onChompKeep,
        onComment
      });
    }
  }
  exports.YAMLMap = YAMLMap;
  exports.findPair = findPair;
});

// node_modules/yaml/dist/schema/common/map.js
var require_map = __commonJS(function(exports) {
  var identity = require_identity();
  var YAMLMap = require_YAMLMap();
  var map = {
    collection: "map",
    default: true,
    nodeClass: YAMLMap.YAMLMap,
    tag: "tag:yaml.org,2002:map",
    resolve(map, onError) {
      if (!identity.isMap(map))
        onError("Expected a mapping for this tag");
      return map;
    },
    createNode: (schema, obj, ctx) => YAMLMap.YAMLMap.from(schema, obj, ctx)
  };
  exports.map = map;
});

// node_modules/yaml/dist/nodes/YAMLSeq.js
var require_YAMLSeq = __commonJS(function(exports) {
  var createNode = require_createNode();
  var stringifyCollection = require_stringifyCollection();
  var Collection = require_Collection();
  var identity = require_identity();
  var Scalar = require_Scalar();
  var toJS = require_toJS();

  class YAMLSeq extends Collection.Collection {
    static get tagName() {
      return "tag:yaml.org,2002:seq";
    }
    constructor(schema) {
      super(identity.SEQ, schema);
      this.items = [];
    }
    add(value) {
      this.items.push(value);
    }
    delete(key) {
      const idx = asItemIndex(key);
      if (typeof idx !== "number")
        return false;
      const del = this.items.splice(idx, 1);
      return del.length > 0;
    }
    get(key, keepScalar) {
      const idx = asItemIndex(key);
      if (typeof idx !== "number")
        return;
      const it = this.items[idx];
      return !keepScalar && identity.isScalar(it) ? it.value : it;
    }
    has(key) {
      const idx = asItemIndex(key);
      return typeof idx === "number" && idx < this.items.length;
    }
    set(key, value) {
      const idx = asItemIndex(key);
      if (typeof idx !== "number")
        throw new Error(`Expected a valid index, not ${key}.`);
      const prev = this.items[idx];
      if (identity.isScalar(prev) && Scalar.isScalarValue(value))
        prev.value = value;
      else
        this.items[idx] = value;
    }
    toJSON(_, ctx) {
      const seq = [];
      if (ctx?.onCreate)
        ctx.onCreate(seq);
      let i = 0;
      for (const item of this.items)
        seq.push(toJS.toJS(item, String(i++), ctx));
      return seq;
    }
    toString(ctx, onComment, onChompKeep) {
      if (!ctx)
        return JSON.stringify(this);
      return stringifyCollection.stringifyCollection(this, ctx, {
        blockItemPrefix: "- ",
        flowChars: { start: "[", end: "]" },
        itemIndent: (ctx.indent || "") + "  ",
        onChompKeep,
        onComment
      });
    }
    static from(schema, obj, ctx) {
      const { replacer } = ctx;
      const seq = new this(schema);
      if (obj && Symbol.iterator in Object(obj)) {
        let i = 0;
        for (let it of obj) {
          if (typeof replacer === "function") {
            const key = obj instanceof Set ? it : String(i++);
            it = replacer.call(obj, key, it);
          }
          seq.items.push(createNode.createNode(it, undefined, ctx));
        }
      }
      return seq;
    }
  }
  function asItemIndex(key) {
    let idx = identity.isScalar(key) ? key.value : key;
    if (idx && typeof idx === "string")
      idx = Number(idx);
    return typeof idx === "number" && Number.isInteger(idx) && idx >= 0 ? idx : null;
  }
  exports.YAMLSeq = YAMLSeq;
});

// node_modules/yaml/dist/schema/common/seq.js
var require_seq = __commonJS(function(exports) {
  var identity = require_identity();
  var YAMLSeq = require_YAMLSeq();
  var seq = {
    collection: "seq",
    default: true,
    nodeClass: YAMLSeq.YAMLSeq,
    tag: "tag:yaml.org,2002:seq",
    resolve(seq, onError) {
      if (!identity.isSeq(seq))
        onError("Expected a sequence for this tag");
      return seq;
    },
    createNode: (schema, obj, ctx) => YAMLSeq.YAMLSeq.from(schema, obj, ctx)
  };
  exports.seq = seq;
});

// node_modules/yaml/dist/schema/common/string.js
var require_string = __commonJS(function(exports) {
  var stringifyString = require_stringifyString();
  var string = {
    identify: (value) => typeof value === "string",
    default: true,
    tag: "tag:yaml.org,2002:str",
    resolve: (str) => str,
    stringify(item, ctx, onComment, onChompKeep) {
      ctx = Object.assign({ actualString: true }, ctx);
      return stringifyString.stringifyString(item, ctx, onComment, onChompKeep);
    }
  };
  exports.string = string;
});

// node_modules/yaml/dist/schema/common/null.js
var require_null = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  var nullTag = {
    identify: (value) => value == null,
    createNode: () => new Scalar.Scalar(null),
    default: true,
    tag: "tag:yaml.org,2002:null",
    test: /^(?:~|[Nn]ull|NULL)?$/,
    resolve: () => new Scalar.Scalar(null),
    stringify: ({ source }, ctx) => typeof source === "string" && nullTag.test.test(source) ? source : ctx.options.nullStr
  };
  exports.nullTag = nullTag;
});

// node_modules/yaml/dist/schema/core/bool.js
var require_bool = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  var boolTag = {
    identify: (value) => typeof value === "boolean",
    default: true,
    tag: "tag:yaml.org,2002:bool",
    test: /^(?:[Tt]rue|TRUE|[Ff]alse|FALSE)$/,
    resolve: (str) => new Scalar.Scalar(str[0] === "t" || str[0] === "T"),
    stringify({ source, value }, ctx) {
      if (source && boolTag.test.test(source)) {
        const sv = source[0] === "t" || source[0] === "T";
        if (value === sv)
          return source;
      }
      return value ? ctx.options.trueStr : ctx.options.falseStr;
    }
  };
  exports.boolTag = boolTag;
});

// node_modules/yaml/dist/stringify/stringifyNumber.js
var require_stringifyNumber = __commonJS(function(exports) {
  function stringifyNumber({ format, minFractionDigits, tag, value }) {
    if (typeof value === "bigint")
      return String(value);
    const num = typeof value === "number" ? value : Number(value);
    if (!isFinite(num))
      return isNaN(num) ? ".nan" : num < 0 ? "-.inf" : ".inf";
    let n = JSON.stringify(value);
    if (!format && minFractionDigits && (!tag || tag === "tag:yaml.org,2002:float") && /^\d/.test(n)) {
      let i = n.indexOf(".");
      if (i < 0) {
        i = n.length;
        n += ".";
      }
      let d = minFractionDigits - (n.length - i - 1);
      while (d-- > 0)
        n += "0";
    }
    return n;
  }
  exports.stringifyNumber = stringifyNumber;
});

// node_modules/yaml/dist/schema/core/float.js
var require_float = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  var stringifyNumber = require_stringifyNumber();
  var floatNaN = {
    identify: (value) => typeof value === "number",
    default: true,
    tag: "tag:yaml.org,2002:float",
    test: /^(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)$/,
    resolve: (str) => str.slice(-3).toLowerCase() === "nan" ? NaN : str[0] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY,
    stringify: stringifyNumber.stringifyNumber
  };
  var floatExp = {
    identify: (value) => typeof value === "number",
    default: true,
    tag: "tag:yaml.org,2002:float",
    format: "EXP",
    test: /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+$/,
    resolve: (str) => parseFloat(str),
    stringify(node) {
      const num = Number(node.value);
      return isFinite(num) ? num.toExponential() : stringifyNumber.stringifyNumber(node);
    }
  };
  var float = {
    identify: (value) => typeof value === "number",
    default: true,
    tag: "tag:yaml.org,2002:float",
    test: /^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*)$/,
    resolve(str) {
      const node = new Scalar.Scalar(parseFloat(str));
      const dot = str.indexOf(".");
      if (dot !== -1 && str[str.length - 1] === "0")
        node.minFractionDigits = str.length - dot - 1;
      return node;
    },
    stringify: stringifyNumber.stringifyNumber
  };
  exports.float = float;
  exports.floatExp = floatExp;
  exports.floatNaN = floatNaN;
});

// node_modules/yaml/dist/schema/core/int.js
var require_int = __commonJS(function(exports) {
  var stringifyNumber = require_stringifyNumber();
  var intIdentify = (value) => typeof value === "bigint" || Number.isInteger(value);
  var intResolve = (str, offset, radix, { intAsBigInt }) => intAsBigInt ? BigInt(str) : parseInt(str.substring(offset), radix);
  function intStringify(node, radix, prefix) {
    const { value } = node;
    if (intIdentify(value) && value >= 0)
      return prefix + value.toString(radix);
    return stringifyNumber.stringifyNumber(node);
  }
  var intOct = {
    identify: (value) => intIdentify(value) && value >= 0,
    default: true,
    tag: "tag:yaml.org,2002:int",
    format: "OCT",
    test: /^0o[0-7]+$/,
    resolve: (str, _onError, opt) => intResolve(str, 2, 8, opt),
    stringify: (node) => intStringify(node, 8, "0o")
  };
  var int = {
    identify: intIdentify,
    default: true,
    tag: "tag:yaml.org,2002:int",
    test: /^[-+]?[0-9]+$/,
    resolve: (str, _onError, opt) => intResolve(str, 0, 10, opt),
    stringify: stringifyNumber.stringifyNumber
  };
  var intHex = {
    identify: (value) => intIdentify(value) && value >= 0,
    default: true,
    tag: "tag:yaml.org,2002:int",
    format: "HEX",
    test: /^0x[0-9a-fA-F]+$/,
    resolve: (str, _onError, opt) => intResolve(str, 2, 16, opt),
    stringify: (node) => intStringify(node, 16, "0x")
  };
  exports.int = int;
  exports.intHex = intHex;
  exports.intOct = intOct;
});

// node_modules/yaml/dist/schema/core/schema.js
var require_schema = __commonJS(function(exports) {
  var map = require_map();
  var _null = require_null();
  var seq = require_seq();
  var string = require_string();
  var bool = require_bool();
  var float = require_float();
  var int = require_int();
  var schema = [
    map.map,
    seq.seq,
    string.string,
    _null.nullTag,
    bool.boolTag,
    int.intOct,
    int.int,
    int.intHex,
    float.floatNaN,
    float.floatExp,
    float.float
  ];
  exports.schema = schema;
});

// node_modules/yaml/dist/schema/json/schema.js
var require_schema2 = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  var map = require_map();
  var seq = require_seq();
  function intIdentify(value) {
    return typeof value === "bigint" || Number.isInteger(value);
  }
  var stringifyJSON = ({ value }) => JSON.stringify(value);
  var jsonScalars = [
    {
      identify: (value) => typeof value === "string",
      default: true,
      tag: "tag:yaml.org,2002:str",
      resolve: (str) => str,
      stringify: stringifyJSON
    },
    {
      identify: (value) => value == null,
      createNode: () => new Scalar.Scalar(null),
      default: true,
      tag: "tag:yaml.org,2002:null",
      test: /^null$/,
      resolve: () => null,
      stringify: stringifyJSON
    },
    {
      identify: (value) => typeof value === "boolean",
      default: true,
      tag: "tag:yaml.org,2002:bool",
      test: /^true$|^false$/,
      resolve: (str) => str === "true",
      stringify: stringifyJSON
    },
    {
      identify: intIdentify,
      default: true,
      tag: "tag:yaml.org,2002:int",
      test: /^-?(?:0|[1-9][0-9]*)$/,
      resolve: (str, _onError, { intAsBigInt }) => intAsBigInt ? BigInt(str) : parseInt(str, 10),
      stringify: ({ value }) => intIdentify(value) ? value.toString() : JSON.stringify(value)
    },
    {
      identify: (value) => typeof value === "number",
      default: true,
      tag: "tag:yaml.org,2002:float",
      test: /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?$/,
      resolve: (str) => parseFloat(str),
      stringify: stringifyJSON
    }
  ];
  var jsonError = {
    default: true,
    tag: "",
    test: /^/,
    resolve(str, onError) {
      onError(`Unresolved plain scalar ${JSON.stringify(str)}`);
      return str;
    }
  };
  var schema = [map.map, seq.seq].concat(jsonScalars, jsonError);
  exports.schema = schema;
});

// node_modules/yaml/dist/schema/yaml-1.1/binary.js
var require_binary = __commonJS(function(exports) {
  var node_buffer = __require("buffer");
  var Scalar = require_Scalar();
  var stringifyString = require_stringifyString();
  var binary = {
    identify: (value) => value instanceof Uint8Array,
    default: false,
    tag: "tag:yaml.org,2002:binary",
    resolve(src, onError) {
      if (typeof node_buffer.Buffer === "function") {
        return node_buffer.Buffer.from(src, "base64");
      } else if (typeof atob === "function") {
        const str = atob(src.replace(/[\n\r]/g, ""));
        const buffer = new Uint8Array(str.length);
        for (let i = 0;i < str.length; ++i)
          buffer[i] = str.charCodeAt(i);
        return buffer;
      } else {
        onError("This environment does not support reading binary tags; either Buffer or atob is required");
        return src;
      }
    },
    stringify({ comment, type, value }, ctx, onComment, onChompKeep) {
      if (!value)
        return "";
      const buf = value;
      let str;
      if (typeof node_buffer.Buffer === "function") {
        str = buf instanceof node_buffer.Buffer ? buf.toString("base64") : node_buffer.Buffer.from(buf.buffer).toString("base64");
      } else if (typeof btoa === "function") {
        let s = "";
        for (let i = 0;i < buf.length; ++i)
          s += String.fromCharCode(buf[i]);
        str = btoa(s);
      } else {
        throw new Error("This environment does not support writing binary tags; either Buffer or btoa is required");
      }
      type ?? (type = Scalar.Scalar.BLOCK_LITERAL);
      if (type !== Scalar.Scalar.QUOTE_DOUBLE) {
        const lineWidth = Math.max(ctx.options.lineWidth - ctx.indent.length, ctx.options.minContentWidth);
        const n = Math.ceil(str.length / lineWidth);
        const lines = new Array(n);
        for (let i = 0, o = 0;i < n; ++i, o += lineWidth) {
          lines[i] = str.substr(o, lineWidth);
        }
        str = lines.join(type === Scalar.Scalar.BLOCK_LITERAL ? `
` : " ");
      }
      return stringifyString.stringifyString({ comment, type, value: str }, ctx, onComment, onChompKeep);
    }
  };
  exports.binary = binary;
});

// node_modules/yaml/dist/schema/yaml-1.1/pairs.js
var require_pairs = __commonJS(function(exports) {
  var identity = require_identity();
  var Pair = require_Pair();
  var Scalar = require_Scalar();
  var YAMLSeq = require_YAMLSeq();
  function resolvePairs(seq, onError) {
    if (identity.isSeq(seq)) {
      for (let i = 0;i < seq.items.length; ++i) {
        let item = seq.items[i];
        if (identity.isPair(item))
          continue;
        else if (identity.isMap(item)) {
          if (item.items.length > 1)
            onError("Each pair must have its own sequence indicator");
          const pair = item.items[0] || new Pair.Pair(new Scalar.Scalar(null));
          if (item.commentBefore)
            pair.key.commentBefore = pair.key.commentBefore ? `${item.commentBefore}
${pair.key.commentBefore}` : item.commentBefore;
          if (item.comment) {
            const cn = pair.value ?? pair.key;
            cn.comment = cn.comment ? `${item.comment}
${cn.comment}` : item.comment;
          }
          item = pair;
        }
        seq.items[i] = identity.isPair(item) ? item : new Pair.Pair(item);
      }
    } else
      onError("Expected a sequence for this tag");
    return seq;
  }
  function createPairs(schema, iterable, ctx) {
    const { replacer } = ctx;
    const pairs = new YAMLSeq.YAMLSeq(schema);
    pairs.tag = "tag:yaml.org,2002:pairs";
    let i = 0;
    if (iterable && Symbol.iterator in Object(iterable))
      for (let it of iterable) {
        if (typeof replacer === "function")
          it = replacer.call(iterable, String(i++), it);
        let key, value;
        if (Array.isArray(it)) {
          if (it.length === 2) {
            key = it[0];
            value = it[1];
          } else
            throw new TypeError(`Expected [key, value] tuple: ${it}`);
        } else if (it && it instanceof Object) {
          const keys = Object.keys(it);
          if (keys.length === 1) {
            key = keys[0];
            value = it[key];
          } else {
            throw new TypeError(`Expected tuple with one key, not ${keys.length} keys`);
          }
        } else {
          key = it;
        }
        pairs.items.push(Pair.createPair(key, value, ctx));
      }
    return pairs;
  }
  var pairs = {
    collection: "seq",
    default: false,
    tag: "tag:yaml.org,2002:pairs",
    resolve: resolvePairs,
    createNode: createPairs
  };
  exports.createPairs = createPairs;
  exports.pairs = pairs;
  exports.resolvePairs = resolvePairs;
});

// node_modules/yaml/dist/schema/yaml-1.1/omap.js
var require_omap = __commonJS(function(exports) {
  var identity = require_identity();
  var toJS = require_toJS();
  var YAMLMap = require_YAMLMap();
  var YAMLSeq = require_YAMLSeq();
  var pairs = require_pairs();

  class YAMLOMap extends YAMLSeq.YAMLSeq {
    constructor() {
      super();
      this.add = YAMLMap.YAMLMap.prototype.add.bind(this);
      this.delete = YAMLMap.YAMLMap.prototype.delete.bind(this);
      this.get = YAMLMap.YAMLMap.prototype.get.bind(this);
      this.has = YAMLMap.YAMLMap.prototype.has.bind(this);
      this.set = YAMLMap.YAMLMap.prototype.set.bind(this);
      this.tag = YAMLOMap.tag;
    }
    toJSON(_, ctx) {
      if (!ctx)
        return super.toJSON(_);
      const map = new Map;
      if (ctx?.onCreate)
        ctx.onCreate(map);
      for (const pair of this.items) {
        let key, value;
        if (identity.isPair(pair)) {
          key = toJS.toJS(pair.key, "", ctx);
          value = toJS.toJS(pair.value, key, ctx);
        } else {
          key = toJS.toJS(pair, "", ctx);
        }
        if (map.has(key))
          throw new Error("Ordered maps must not include duplicate keys");
        map.set(key, value);
      }
      return map;
    }
    static from(schema, iterable, ctx) {
      const pairs$1 = pairs.createPairs(schema, iterable, ctx);
      const omap = new this;
      omap.items = pairs$1.items;
      return omap;
    }
  }
  YAMLOMap.tag = "tag:yaml.org,2002:omap";
  var omap = {
    collection: "seq",
    identify: (value) => value instanceof Map,
    nodeClass: YAMLOMap,
    default: false,
    tag: "tag:yaml.org,2002:omap",
    resolve(seq, onError) {
      const pairs$1 = pairs.resolvePairs(seq, onError);
      const seenKeys = [];
      for (const { key } of pairs$1.items) {
        if (identity.isScalar(key)) {
          if (seenKeys.includes(key.value)) {
            onError(`Ordered maps must not include duplicate keys: ${key.value}`);
          } else {
            seenKeys.push(key.value);
          }
        }
      }
      return Object.assign(new YAMLOMap, pairs$1);
    },
    createNode: (schema, iterable, ctx) => YAMLOMap.from(schema, iterable, ctx)
  };
  exports.YAMLOMap = YAMLOMap;
  exports.omap = omap;
});

// node_modules/yaml/dist/schema/yaml-1.1/bool.js
var require_bool2 = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  function boolStringify({ value, source }, ctx) {
    const boolObj = value ? trueTag : falseTag;
    if (source && boolObj.test.test(source))
      return source;
    return value ? ctx.options.trueStr : ctx.options.falseStr;
  }
  var trueTag = {
    identify: (value) => value === true,
    default: true,
    tag: "tag:yaml.org,2002:bool",
    test: /^(?:Y|y|[Yy]es|YES|[Tt]rue|TRUE|[Oo]n|ON)$/,
    resolve: () => new Scalar.Scalar(true),
    stringify: boolStringify
  };
  var falseTag = {
    identify: (value) => value === false,
    default: true,
    tag: "tag:yaml.org,2002:bool",
    test: /^(?:N|n|[Nn]o|NO|[Ff]alse|FALSE|[Oo]ff|OFF)$/,
    resolve: () => new Scalar.Scalar(false),
    stringify: boolStringify
  };
  exports.falseTag = falseTag;
  exports.trueTag = trueTag;
});

// node_modules/yaml/dist/schema/yaml-1.1/float.js
var require_float2 = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  var stringifyNumber = require_stringifyNumber();
  var floatNaN = {
    identify: (value) => typeof value === "number",
    default: true,
    tag: "tag:yaml.org,2002:float",
    test: /^(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)$/,
    resolve: (str) => str.slice(-3).toLowerCase() === "nan" ? NaN : str[0] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY,
    stringify: stringifyNumber.stringifyNumber
  };
  var floatExp = {
    identify: (value) => typeof value === "number",
    default: true,
    tag: "tag:yaml.org,2002:float",
    format: "EXP",
    test: /^[-+]?(?:[0-9][0-9_]*)?(?:\.[0-9_]*)?[eE][-+]?[0-9]+$/,
    resolve: (str) => parseFloat(str.replace(/_/g, "")),
    stringify(node) {
      const num = Number(node.value);
      return isFinite(num) ? num.toExponential() : stringifyNumber.stringifyNumber(node);
    }
  };
  var float = {
    identify: (value) => typeof value === "number",
    default: true,
    tag: "tag:yaml.org,2002:float",
    test: /^[-+]?(?:[0-9][0-9_]*)?\.[0-9_]*$/,
    resolve(str) {
      const node = new Scalar.Scalar(parseFloat(str.replace(/_/g, "")));
      const dot = str.indexOf(".");
      if (dot !== -1) {
        const f = str.substring(dot + 1).replace(/_/g, "");
        if (f[f.length - 1] === "0")
          node.minFractionDigits = f.length;
      }
      return node;
    },
    stringify: stringifyNumber.stringifyNumber
  };
  exports.float = float;
  exports.floatExp = floatExp;
  exports.floatNaN = floatNaN;
});

// node_modules/yaml/dist/schema/yaml-1.1/int.js
var require_int2 = __commonJS(function(exports) {
  var stringifyNumber = require_stringifyNumber();
  var intIdentify = (value) => typeof value === "bigint" || Number.isInteger(value);
  function intResolve(str, offset, radix, { intAsBigInt }) {
    const sign = str[0];
    if (sign === "-" || sign === "+")
      offset += 1;
    str = str.substring(offset).replace(/_/g, "");
    if (intAsBigInt) {
      switch (radix) {
        case 2:
          str = `0b${str}`;
          break;
        case 8:
          str = `0o${str}`;
          break;
        case 16:
          str = `0x${str}`;
          break;
      }
      const n = BigInt(str);
      return sign === "-" ? BigInt(-1) * n : n;
    }
    const n = parseInt(str, radix);
    return sign === "-" ? -1 * n : n;
  }
  function intStringify(node, radix, prefix) {
    const { value } = node;
    if (intIdentify(value)) {
      const str = value.toString(radix);
      return value < 0 ? "-" + prefix + str.substr(1) : prefix + str;
    }
    return stringifyNumber.stringifyNumber(node);
  }
  var intBin = {
    identify: intIdentify,
    default: true,
    tag: "tag:yaml.org,2002:int",
    format: "BIN",
    test: /^[-+]?0b[0-1_]+$/,
    resolve: (str, _onError, opt) => intResolve(str, 2, 2, opt),
    stringify: (node) => intStringify(node, 2, "0b")
  };
  var intOct = {
    identify: intIdentify,
    default: true,
    tag: "tag:yaml.org,2002:int",
    format: "OCT",
    test: /^[-+]?0[0-7_]+$/,
    resolve: (str, _onError, opt) => intResolve(str, 1, 8, opt),
    stringify: (node) => intStringify(node, 8, "0")
  };
  var int = {
    identify: intIdentify,
    default: true,
    tag: "tag:yaml.org,2002:int",
    test: /^[-+]?[0-9][0-9_]*$/,
    resolve: (str, _onError, opt) => intResolve(str, 0, 10, opt),
    stringify: stringifyNumber.stringifyNumber
  };
  var intHex = {
    identify: intIdentify,
    default: true,
    tag: "tag:yaml.org,2002:int",
    format: "HEX",
    test: /^[-+]?0x[0-9a-fA-F_]+$/,
    resolve: (str, _onError, opt) => intResolve(str, 2, 16, opt),
    stringify: (node) => intStringify(node, 16, "0x")
  };
  exports.int = int;
  exports.intBin = intBin;
  exports.intHex = intHex;
  exports.intOct = intOct;
});

// node_modules/yaml/dist/schema/yaml-1.1/set.js
var require_set = __commonJS(function(exports) {
  var identity = require_identity();
  var Pair = require_Pair();
  var YAMLMap = require_YAMLMap();

  class YAMLSet extends YAMLMap.YAMLMap {
    constructor(schema) {
      super(schema);
      this.tag = YAMLSet.tag;
    }
    add(key) {
      let pair;
      if (identity.isPair(key))
        pair = key;
      else if (key && typeof key === "object" && "key" in key && "value" in key && key.value === null)
        pair = new Pair.Pair(key.key, null);
      else
        pair = new Pair.Pair(key, null);
      const prev = YAMLMap.findPair(this.items, pair.key);
      if (!prev)
        this.items.push(pair);
    }
    get(key, keepPair) {
      const pair = YAMLMap.findPair(this.items, key);
      return !keepPair && identity.isPair(pair) ? identity.isScalar(pair.key) ? pair.key.value : pair.key : pair;
    }
    set(key, value) {
      if (typeof value !== "boolean")
        throw new Error(`Expected boolean value for set(key, value) in a YAML set, not ${typeof value}`);
      const prev = YAMLMap.findPair(this.items, key);
      if (prev && !value) {
        this.items.splice(this.items.indexOf(prev), 1);
      } else if (!prev && value) {
        this.items.push(new Pair.Pair(key));
      }
    }
    toJSON(_, ctx) {
      return super.toJSON(_, ctx, Set);
    }
    toString(ctx, onComment, onChompKeep) {
      if (!ctx)
        return JSON.stringify(this);
      if (this.hasAllNullValues(true))
        return super.toString(Object.assign({}, ctx, { allNullValues: true }), onComment, onChompKeep);
      else
        throw new Error("Set items must all have null values");
    }
    static from(schema, iterable, ctx) {
      const { replacer } = ctx;
      const set = new this(schema);
      if (iterable && Symbol.iterator in Object(iterable))
        for (let value of iterable) {
          if (typeof replacer === "function")
            value = replacer.call(iterable, value, value);
          set.items.push(Pair.createPair(value, null, ctx));
        }
      return set;
    }
  }
  YAMLSet.tag = "tag:yaml.org,2002:set";
  var set = {
    collection: "map",
    identify: (value) => value instanceof Set,
    nodeClass: YAMLSet,
    default: false,
    tag: "tag:yaml.org,2002:set",
    createNode: (schema, iterable, ctx) => YAMLSet.from(schema, iterable, ctx),
    resolve(map, onError) {
      if (identity.isMap(map)) {
        if (map.hasAllNullValues(true))
          return Object.assign(new YAMLSet, map);
        else
          onError("Set items must all have null values");
      } else
        onError("Expected a mapping for this tag");
      return map;
    }
  };
  exports.YAMLSet = YAMLSet;
  exports.set = set;
});

// node_modules/yaml/dist/schema/yaml-1.1/timestamp.js
var require_timestamp = __commonJS(function(exports) {
  var stringifyNumber = require_stringifyNumber();
  function parseSexagesimal(str, asBigInt) {
    const sign = str[0];
    const parts = sign === "-" || sign === "+" ? str.substring(1) : str;
    const num = (n) => asBigInt ? BigInt(n) : Number(n);
    const res = parts.replace(/_/g, "").split(":").reduce((res, p) => res * num(60) + num(p), num(0));
    return sign === "-" ? num(-1) * res : res;
  }
  function stringifySexagesimal(node) {
    let { value } = node;
    let num = (n) => n;
    if (typeof value === "bigint")
      num = (n) => BigInt(n);
    else if (isNaN(value) || !isFinite(value))
      return stringifyNumber.stringifyNumber(node);
    let sign = "";
    if (value < 0) {
      sign = "-";
      value *= num(-1);
    }
    const _60 = num(60);
    const parts = [value % _60];
    if (value < 60) {
      parts.unshift(0);
    } else {
      value = (value - parts[0]) / _60;
      parts.unshift(value % _60);
      if (value >= 60) {
        value = (value - parts[0]) / _60;
        parts.unshift(value);
      }
    }
    return sign + parts.map((n) => String(n).padStart(2, "0")).join(":").replace(/000000\d*$/, "");
  }
  var intTime = {
    identify: (value) => typeof value === "bigint" || Number.isInteger(value),
    default: true,
    tag: "tag:yaml.org,2002:int",
    format: "TIME",
    test: /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+$/,
    resolve: (str, _onError, { intAsBigInt }) => parseSexagesimal(str, intAsBigInt),
    stringify: stringifySexagesimal
  };
  var floatTime = {
    identify: (value) => typeof value === "number",
    default: true,
    tag: "tag:yaml.org,2002:float",
    format: "TIME",
    test: /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*$/,
    resolve: (str) => parseSexagesimal(str, false),
    stringify: stringifySexagesimal
  };
  var timestamp = {
    identify: (value) => value instanceof Date,
    default: true,
    tag: "tag:yaml.org,2002:timestamp",
    test: RegExp("^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})" + "(?:" + "(?:t|T|[ \\t]+)" + "([0-9]{1,2}):([0-9]{1,2}):([0-9]{1,2}(\\.[0-9]+)?)" + "(?:[ \\t]*(Z|[-+][012]?[0-9](?::[0-9]{2})?))?" + ")?$"),
    resolve(str) {
      const match = str.match(timestamp.test);
      if (!match)
        throw new Error("!!timestamp expects a date, starting with yyyy-mm-dd");
      const [, year, month, day, hour, minute, second] = match.map(Number);
      const millisec = match[7] ? Number((match[7] + "00").substr(1, 3)) : 0;
      let date = Date.UTC(year, month - 1, day, hour || 0, minute || 0, second || 0, millisec);
      const tz = match[8];
      if (tz && tz !== "Z") {
        let d = parseSexagesimal(tz, false);
        if (Math.abs(d) < 30)
          d *= 60;
        date -= 60000 * d;
      }
      return new Date(date);
    },
    stringify: ({ value }) => value?.toISOString().replace(/(T00:00:00)?\.000Z$/, "") ?? ""
  };
  exports.floatTime = floatTime;
  exports.intTime = intTime;
  exports.timestamp = timestamp;
});

// node_modules/yaml/dist/schema/yaml-1.1/schema.js
var require_schema3 = __commonJS(function(exports) {
  var map = require_map();
  var _null = require_null();
  var seq = require_seq();
  var string = require_string();
  var binary = require_binary();
  var bool = require_bool2();
  var float = require_float2();
  var int = require_int2();
  var merge = require_merge();
  var omap = require_omap();
  var pairs = require_pairs();
  var set = require_set();
  var timestamp = require_timestamp();
  var schema = [
    map.map,
    seq.seq,
    string.string,
    _null.nullTag,
    bool.trueTag,
    bool.falseTag,
    int.intBin,
    int.intOct,
    int.int,
    int.intHex,
    float.floatNaN,
    float.floatExp,
    float.float,
    binary.binary,
    merge.merge,
    omap.omap,
    pairs.pairs,
    set.set,
    timestamp.intTime,
    timestamp.floatTime,
    timestamp.timestamp
  ];
  exports.schema = schema;
});

// node_modules/yaml/dist/schema/tags.js
var require_tags = __commonJS(function(exports) {
  var map = require_map();
  var _null = require_null();
  var seq = require_seq();
  var string = require_string();
  var bool = require_bool();
  var float = require_float();
  var int = require_int();
  var schema = require_schema();
  var schema$1 = require_schema2();
  var binary = require_binary();
  var merge = require_merge();
  var omap = require_omap();
  var pairs = require_pairs();
  var schema$2 = require_schema3();
  var set = require_set();
  var timestamp = require_timestamp();
  var schemas = new Map([
    ["core", schema.schema],
    ["failsafe", [map.map, seq.seq, string.string]],
    ["json", schema$1.schema],
    ["yaml11", schema$2.schema],
    ["yaml-1.1", schema$2.schema]
  ]);
  var tagsByName = {
    binary: binary.binary,
    bool: bool.boolTag,
    float: float.float,
    floatExp: float.floatExp,
    floatNaN: float.floatNaN,
    floatTime: timestamp.floatTime,
    int: int.int,
    intHex: int.intHex,
    intOct: int.intOct,
    intTime: timestamp.intTime,
    map: map.map,
    merge: merge.merge,
    null: _null.nullTag,
    omap: omap.omap,
    pairs: pairs.pairs,
    seq: seq.seq,
    set: set.set,
    timestamp: timestamp.timestamp
  };
  var coreKnownTags = {
    "tag:yaml.org,2002:binary": binary.binary,
    "tag:yaml.org,2002:merge": merge.merge,
    "tag:yaml.org,2002:omap": omap.omap,
    "tag:yaml.org,2002:pairs": pairs.pairs,
    "tag:yaml.org,2002:set": set.set,
    "tag:yaml.org,2002:timestamp": timestamp.timestamp
  };
  function getTags(customTags, schemaName, addMergeTag) {
    const schemaTags = schemas.get(schemaName);
    if (schemaTags && !customTags) {
      return addMergeTag && !schemaTags.includes(merge.merge) ? schemaTags.concat(merge.merge) : schemaTags.slice();
    }
    let tags = schemaTags;
    if (!tags) {
      if (Array.isArray(customTags))
        tags = [];
      else {
        const keys = Array.from(schemas.keys()).filter((key) => key !== "yaml11").map((key) => JSON.stringify(key)).join(", ");
        throw new Error(`Unknown schema "${schemaName}"; use one of ${keys} or define customTags array`);
      }
    }
    if (Array.isArray(customTags)) {
      for (const tag of customTags)
        tags = tags.concat(tag);
    } else if (typeof customTags === "function") {
      tags = customTags(tags.slice());
    }
    if (addMergeTag)
      tags = tags.concat(merge.merge);
    return tags.reduce((tags, tag) => {
      const tagObj = typeof tag === "string" ? tagsByName[tag] : tag;
      if (!tagObj) {
        const tagName = JSON.stringify(tag);
        const keys = Object.keys(tagsByName).map((key) => JSON.stringify(key)).join(", ");
        throw new Error(`Unknown custom tag ${tagName}; use one of ${keys}`);
      }
      if (!tags.includes(tagObj))
        tags.push(tagObj);
      return tags;
    }, []);
  }
  exports.coreKnownTags = coreKnownTags;
  exports.getTags = getTags;
});

// node_modules/yaml/dist/schema/Schema.js
var require_Schema = __commonJS(function(exports) {
  var identity = require_identity();
  var map = require_map();
  var seq = require_seq();
  var string = require_string();
  var tags = require_tags();
  var sortMapEntriesByKey = (a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

  class Schema {
    constructor({ compat, customTags, merge, resolveKnownTags, schema, sortMapEntries, toStringDefaults }) {
      this.compat = Array.isArray(compat) ? tags.getTags(compat, "compat") : compat ? tags.getTags(null, compat) : null;
      this.name = typeof schema === "string" && schema || "core";
      this.knownTags = resolveKnownTags ? tags.coreKnownTags : {};
      this.tags = tags.getTags(customTags, this.name, merge);
      this.toStringOptions = toStringDefaults ?? null;
      Object.defineProperty(this, identity.MAP, { value: map.map });
      Object.defineProperty(this, identity.SCALAR, { value: string.string });
      Object.defineProperty(this, identity.SEQ, { value: seq.seq });
      this.sortMapEntries = typeof sortMapEntries === "function" ? sortMapEntries : sortMapEntries === true ? sortMapEntriesByKey : null;
    }
    clone() {
      const copy = Object.create(Schema.prototype, Object.getOwnPropertyDescriptors(this));
      copy.tags = this.tags.slice();
      return copy;
    }
  }
  exports.Schema = Schema;
});

// node_modules/yaml/dist/stringify/stringifyDocument.js
var require_stringifyDocument = __commonJS(function(exports) {
  var identity = require_identity();
  var stringify = require_stringify();
  var stringifyComment = require_stringifyComment();
  function stringifyDocument(doc, options) {
    const lines = [];
    let hasDirectives = options.directives === true;
    if (options.directives !== false && doc.directives) {
      const dir = doc.directives.toString(doc);
      if (dir) {
        lines.push(dir);
        hasDirectives = true;
      } else if (doc.directives.docStart)
        hasDirectives = true;
    }
    if (hasDirectives)
      lines.push("---");
    const ctx = stringify.createStringifyContext(doc, options);
    const { commentString } = ctx.options;
    if (doc.commentBefore) {
      if (lines.length !== 1)
        lines.unshift("");
      const cs = commentString(doc.commentBefore);
      lines.unshift(stringifyComment.indentComment(cs, ""));
    }
    let chompKeep = false;
    let contentComment = null;
    if (doc.contents) {
      if (identity.isNode(doc.contents)) {
        if (doc.contents.spaceBefore && hasDirectives)
          lines.push("");
        if (doc.contents.commentBefore) {
          const cs = commentString(doc.contents.commentBefore);
          lines.push(stringifyComment.indentComment(cs, ""));
        }
        ctx.forceBlockIndent = !!doc.comment;
        contentComment = doc.contents.comment;
      }
      const onChompKeep = contentComment ? undefined : () => chompKeep = true;
      let body = stringify.stringify(doc.contents, ctx, () => contentComment = null, onChompKeep);
      if (contentComment)
        body += stringifyComment.lineComment(body, "", commentString(contentComment));
      if ((body[0] === "|" || body[0] === ">") && lines[lines.length - 1] === "---") {
        lines[lines.length - 1] = `--- ${body}`;
      } else
        lines.push(body);
    } else {
      lines.push(stringify.stringify(doc.contents, ctx));
    }
    if (doc.directives?.docEnd) {
      if (doc.comment) {
        const cs = commentString(doc.comment);
        if (cs.includes(`
`)) {
          lines.push("...");
          lines.push(stringifyComment.indentComment(cs, ""));
        } else {
          lines.push(`... ${cs}`);
        }
      } else {
        lines.push("...");
      }
    } else {
      let dc = doc.comment;
      if (dc && chompKeep)
        dc = dc.replace(/^\n+/, "");
      if (dc) {
        if ((!chompKeep || contentComment) && lines[lines.length - 1] !== "")
          lines.push("");
        lines.push(stringifyComment.indentComment(commentString(dc), ""));
      }
    }
    return lines.join(`
`) + `
`;
  }
  exports.stringifyDocument = stringifyDocument;
});

// node_modules/yaml/dist/doc/Document.js
var require_Document = __commonJS(function(exports) {
  var Alias = require_Alias();
  var Collection = require_Collection();
  var identity = require_identity();
  var Pair = require_Pair();
  var toJS = require_toJS();
  var Schema = require_Schema();
  var stringifyDocument = require_stringifyDocument();
  var anchors = require_anchors();
  var applyReviver = require_applyReviver();
  var createNode = require_createNode();
  var directives = require_directives();

  class Document {
    constructor(value, replacer, options) {
      this.commentBefore = null;
      this.comment = null;
      this.errors = [];
      this.warnings = [];
      Object.defineProperty(this, identity.NODE_TYPE, { value: identity.DOC });
      let _replacer = null;
      if (typeof replacer === "function" || Array.isArray(replacer)) {
        _replacer = replacer;
      } else if (options === undefined && replacer) {
        options = replacer;
        replacer = undefined;
      }
      const opt = Object.assign({
        intAsBigInt: false,
        keepSourceTokens: false,
        logLevel: "warn",
        prettyErrors: true,
        strict: true,
        stringKeys: false,
        uniqueKeys: true,
        version: "1.2"
      }, options);
      this.options = opt;
      let { version } = opt;
      if (options?._directives) {
        this.directives = options._directives.atDocument();
        if (this.directives.yaml.explicit)
          version = this.directives.yaml.version;
      } else
        this.directives = new directives.Directives({ version });
      this.setSchema(version, options);
      this.contents = value === undefined ? null : this.createNode(value, _replacer, options);
    }
    clone() {
      const copy = Object.create(Document.prototype, {
        [identity.NODE_TYPE]: { value: identity.DOC }
      });
      copy.commentBefore = this.commentBefore;
      copy.comment = this.comment;
      copy.errors = this.errors.slice();
      copy.warnings = this.warnings.slice();
      copy.options = Object.assign({}, this.options);
      if (this.directives)
        copy.directives = this.directives.clone();
      copy.schema = this.schema.clone();
      copy.contents = identity.isNode(this.contents) ? this.contents.clone(copy.schema) : this.contents;
      if (this.range)
        copy.range = this.range.slice();
      return copy;
    }
    add(value) {
      if (assertCollection(this.contents))
        this.contents.add(value);
    }
    addIn(path, value) {
      if (assertCollection(this.contents))
        this.contents.addIn(path, value);
    }
    createAlias(node, name) {
      if (!node.anchor) {
        const prev = anchors.anchorNames(this);
        node.anchor = !name || prev.has(name) ? anchors.findNewAnchor(name || "a", prev) : name;
      }
      return new Alias.Alias(node.anchor);
    }
    createNode(value, replacer, options) {
      let _replacer = undefined;
      if (typeof replacer === "function") {
        value = replacer.call({ "": value }, "", value);
        _replacer = replacer;
      } else if (Array.isArray(replacer)) {
        const keyToStr = (v) => typeof v === "number" || v instanceof String || v instanceof Number;
        const asStr = replacer.filter(keyToStr).map(String);
        if (asStr.length > 0)
          replacer = replacer.concat(asStr);
        _replacer = replacer;
      } else if (options === undefined && replacer) {
        options = replacer;
        replacer = undefined;
      }
      const { aliasDuplicateObjects, anchorPrefix, flow, keepUndefined, onTagObj, tag } = options ?? {};
      const { onAnchor, setAnchors, sourceObjects } = anchors.createNodeAnchors(this, anchorPrefix || "a");
      const ctx = {
        aliasDuplicateObjects: aliasDuplicateObjects ?? true,
        keepUndefined: keepUndefined ?? false,
        onAnchor,
        onTagObj,
        replacer: _replacer,
        schema: this.schema,
        sourceObjects
      };
      const node = createNode.createNode(value, tag, ctx);
      if (flow && identity.isCollection(node))
        node.flow = true;
      setAnchors();
      return node;
    }
    createPair(key, value, options = {}) {
      const k = this.createNode(key, null, options);
      const v = this.createNode(value, null, options);
      return new Pair.Pair(k, v);
    }
    delete(key) {
      return assertCollection(this.contents) ? this.contents.delete(key) : false;
    }
    deleteIn(path) {
      if (Collection.isEmptyPath(path)) {
        if (this.contents == null)
          return false;
        this.contents = null;
        return true;
      }
      return assertCollection(this.contents) ? this.contents.deleteIn(path) : false;
    }
    get(key, keepScalar) {
      return identity.isCollection(this.contents) ? this.contents.get(key, keepScalar) : undefined;
    }
    getIn(path, keepScalar) {
      if (Collection.isEmptyPath(path))
        return !keepScalar && identity.isScalar(this.contents) ? this.contents.value : this.contents;
      return identity.isCollection(this.contents) ? this.contents.getIn(path, keepScalar) : undefined;
    }
    has(key) {
      return identity.isCollection(this.contents) ? this.contents.has(key) : false;
    }
    hasIn(path) {
      if (Collection.isEmptyPath(path))
        return this.contents !== undefined;
      return identity.isCollection(this.contents) ? this.contents.hasIn(path) : false;
    }
    set(key, value) {
      if (this.contents == null) {
        this.contents = Collection.collectionFromPath(this.schema, [key], value);
      } else if (assertCollection(this.contents)) {
        this.contents.set(key, value);
      }
    }
    setIn(path, value) {
      if (Collection.isEmptyPath(path)) {
        this.contents = value;
      } else if (this.contents == null) {
        this.contents = Collection.collectionFromPath(this.schema, Array.from(path), value);
      } else if (assertCollection(this.contents)) {
        this.contents.setIn(path, value);
      }
    }
    setSchema(version, options = {}) {
      if (typeof version === "number")
        version = String(version);
      let opt;
      switch (version) {
        case "1.1":
          if (this.directives)
            this.directives.yaml.version = "1.1";
          else
            this.directives = new directives.Directives({ version: "1.1" });
          opt = { resolveKnownTags: false, schema: "yaml-1.1" };
          break;
        case "1.2":
        case "next":
          if (this.directives)
            this.directives.yaml.version = version;
          else
            this.directives = new directives.Directives({ version });
          opt = { resolveKnownTags: true, schema: "core" };
          break;
        case null:
          if (this.directives)
            delete this.directives;
          opt = null;
          break;
        default: {
          const sv = JSON.stringify(version);
          throw new Error(`Expected '1.1', '1.2' or null as first argument, but found: ${sv}`);
        }
      }
      if (options.schema instanceof Object)
        this.schema = options.schema;
      else if (opt)
        this.schema = new Schema.Schema(Object.assign(opt, options));
      else
        throw new Error(`With a null YAML version, the { schema: Schema } option is required`);
    }
    toJS({ json, jsonArg, mapAsMap, maxAliasCount, onAnchor, reviver } = {}) {
      const ctx = {
        anchors: new Map,
        doc: this,
        keep: !json,
        mapAsMap: mapAsMap === true,
        mapKeyWarned: false,
        maxAliasCount: typeof maxAliasCount === "number" ? maxAliasCount : 100
      };
      const res = toJS.toJS(this.contents, jsonArg ?? "", ctx);
      if (typeof onAnchor === "function")
        for (const { count, res } of ctx.anchors.values())
          onAnchor(res, count);
      return typeof reviver === "function" ? applyReviver.applyReviver(reviver, { "": res }, "", res) : res;
    }
    toJSON(jsonArg, onAnchor) {
      return this.toJS({ json: true, jsonArg, mapAsMap: false, onAnchor });
    }
    toString(options = {}) {
      if (this.errors.length > 0)
        throw new Error("Document with errors cannot be stringified");
      if ("indent" in options && (!Number.isInteger(options.indent) || Number(options.indent) <= 0)) {
        const s = JSON.stringify(options.indent);
        throw new Error(`"indent" option must be a positive integer, not ${s}`);
      }
      return stringifyDocument.stringifyDocument(this, options);
    }
  }
  function assertCollection(contents) {
    if (identity.isCollection(contents))
      return true;
    throw new Error("Expected a YAML collection as document contents");
  }
  exports.Document = Document;
});

// node_modules/yaml/dist/errors.js
var require_errors = __commonJS(function(exports) {
  class YAMLError extends Error {
    constructor(name, pos, code, message) {
      super();
      this.name = name;
      this.code = code;
      this.message = message;
      this.pos = pos;
    }
  }

  class YAMLParseError extends YAMLError {
    constructor(pos, code, message) {
      super("YAMLParseError", pos, code, message);
    }
  }

  class YAMLWarning extends YAMLError {
    constructor(pos, code, message) {
      super("YAMLWarning", pos, code, message);
    }
  }
  var prettifyError = (src, lc) => (error) => {
    if (error.pos[0] === -1)
      return;
    error.linePos = error.pos.map((pos) => lc.linePos(pos));
    const { line, col } = error.linePos[0];
    error.message += ` at line ${line}, column ${col}`;
    let ci = col - 1;
    let lineStr = src.substring(lc.lineStarts[line - 1], lc.lineStarts[line]).replace(/[\n\r]+$/, "");
    if (ci >= 60 && lineStr.length > 80) {
      const trimStart = Math.min(ci - 39, lineStr.length - 79);
      lineStr = "…" + lineStr.substring(trimStart);
      ci -= trimStart - 1;
    }
    if (lineStr.length > 80)
      lineStr = lineStr.substring(0, 79) + "…";
    if (line > 1 && /^ *$/.test(lineStr.substring(0, ci))) {
      let prev = src.substring(lc.lineStarts[line - 2], lc.lineStarts[line - 1]);
      if (prev.length > 80)
        prev = prev.substring(0, 79) + `…
`;
      lineStr = prev + lineStr;
    }
    if (/[^ ]/.test(lineStr)) {
      let count = 1;
      const end = error.linePos[1];
      if (end && end.line === line && end.col > col) {
        count = Math.max(1, Math.min(end.col - col, 80 - ci));
      }
      const pointer = " ".repeat(ci) + "^".repeat(count);
      error.message += `:

${lineStr}
${pointer}
`;
    }
  };
  exports.YAMLError = YAMLError;
  exports.YAMLParseError = YAMLParseError;
  exports.YAMLWarning = YAMLWarning;
  exports.prettifyError = prettifyError;
});

// node_modules/yaml/dist/compose/resolve-props.js
var require_resolve_props = __commonJS(function(exports) {
  function resolveProps(tokens, { flow, indicator, next, offset, onError, parentIndent, startOnNewline }) {
    let spaceBefore = false;
    let atNewline = startOnNewline;
    let hasSpace = startOnNewline;
    let comment = "";
    let commentSep = "";
    let hasNewline = false;
    let reqSpace = false;
    let tab = null;
    let anchor = null;
    let tag = null;
    let newlineAfterProp = null;
    let comma = null;
    let found = null;
    let start = null;
    for (const token of tokens) {
      if (reqSpace) {
        if (token.type !== "space" && token.type !== "newline" && token.type !== "comma")
          onError(token.offset, "MISSING_CHAR", "Tags and anchors must be separated from the next token by white space");
        reqSpace = false;
      }
      if (tab) {
        if (atNewline && token.type !== "comment" && token.type !== "newline") {
          onError(tab, "TAB_AS_INDENT", "Tabs are not allowed as indentation");
        }
        tab = null;
      }
      switch (token.type) {
        case "space":
          if (!flow && (indicator !== "doc-start" || next?.type !== "flow-collection") && token.source.includes("\t")) {
            tab = token;
          }
          hasSpace = true;
          break;
        case "comment": {
          if (!hasSpace)
            onError(token, "MISSING_CHAR", "Comments must be separated from other tokens by white space characters");
          const cb = token.source.substring(1) || " ";
          if (!comment)
            comment = cb;
          else
            comment += commentSep + cb;
          commentSep = "";
          atNewline = false;
          break;
        }
        case "newline":
          if (atNewline) {
            if (comment)
              comment += token.source;
            else if (!found || indicator !== "seq-item-ind")
              spaceBefore = true;
          } else
            commentSep += token.source;
          atNewline = true;
          hasNewline = true;
          if (anchor || tag)
            newlineAfterProp = token;
          hasSpace = true;
          break;
        case "anchor":
          if (anchor)
            onError(token, "MULTIPLE_ANCHORS", "A node can have at most one anchor");
          if (token.source.endsWith(":"))
            onError(token.offset + token.source.length - 1, "BAD_ALIAS", "Anchor ending in : is ambiguous", true);
          anchor = token;
          start ?? (start = token.offset);
          atNewline = false;
          hasSpace = false;
          reqSpace = true;
          break;
        case "tag": {
          if (tag)
            onError(token, "MULTIPLE_TAGS", "A node can have at most one tag");
          tag = token;
          start ?? (start = token.offset);
          atNewline = false;
          hasSpace = false;
          reqSpace = true;
          break;
        }
        case indicator:
          if (anchor || tag)
            onError(token, "BAD_PROP_ORDER", `Anchors and tags must be after the ${token.source} indicator`);
          if (found)
            onError(token, "UNEXPECTED_TOKEN", `Unexpected ${token.source} in ${flow ?? "collection"}`);
          found = token;
          atNewline = indicator === "seq-item-ind" || indicator === "explicit-key-ind";
          hasSpace = false;
          break;
        case "comma":
          if (flow) {
            if (comma)
              onError(token, "UNEXPECTED_TOKEN", `Unexpected , in ${flow}`);
            comma = token;
            atNewline = false;
            hasSpace = false;
            break;
          }
        default:
          onError(token, "UNEXPECTED_TOKEN", `Unexpected ${token.type} token`);
          atNewline = false;
          hasSpace = false;
      }
    }
    const last = tokens[tokens.length - 1];
    const end = last ? last.offset + last.source.length : offset;
    if (reqSpace && next && next.type !== "space" && next.type !== "newline" && next.type !== "comma" && (next.type !== "scalar" || next.source !== "")) {
      onError(next.offset, "MISSING_CHAR", "Tags and anchors must be separated from the next token by white space");
    }
    if (tab && (atNewline && tab.indent <= parentIndent || next?.type === "block-map" || next?.type === "block-seq"))
      onError(tab, "TAB_AS_INDENT", "Tabs are not allowed as indentation");
    return {
      comma,
      found,
      spaceBefore,
      comment,
      hasNewline,
      anchor,
      tag,
      newlineAfterProp,
      end,
      start: start ?? end
    };
  }
  exports.resolveProps = resolveProps;
});

// node_modules/yaml/dist/compose/util-contains-newline.js
var require_util_contains_newline = __commonJS(function(exports) {
  function containsNewline(key) {
    if (!key)
      return null;
    switch (key.type) {
      case "alias":
      case "scalar":
      case "double-quoted-scalar":
      case "single-quoted-scalar":
        if (key.source.includes(`
`))
          return true;
        if (key.end) {
          for (const st of key.end)
            if (st.type === "newline")
              return true;
        }
        return false;
      case "flow-collection":
        for (const it of key.items) {
          for (const st of it.start)
            if (st.type === "newline")
              return true;
          if (it.sep) {
            for (const st of it.sep)
              if (st.type === "newline")
                return true;
          }
          if (containsNewline(it.key) || containsNewline(it.value))
            return true;
        }
        return false;
      default:
        return true;
    }
  }
  exports.containsNewline = containsNewline;
});

// node_modules/yaml/dist/compose/util-flow-indent-check.js
var require_util_flow_indent_check = __commonJS(function(exports) {
  var utilContainsNewline = require_util_contains_newline();
  function flowIndentCheck(indent, fc, onError) {
    if (fc?.type === "flow-collection") {
      const end = fc.end[0];
      if (end.indent === indent && (end.source === "]" || end.source === "}") && utilContainsNewline.containsNewline(fc)) {
        const msg = "Flow end indicator should be more indented than parent";
        onError(end, "BAD_INDENT", msg, true);
      }
    }
  }
  exports.flowIndentCheck = flowIndentCheck;
});

// node_modules/yaml/dist/compose/util-map-includes.js
var require_util_map_includes = __commonJS(function(exports) {
  var identity = require_identity();
  function mapIncludes(ctx, items, search) {
    const { uniqueKeys } = ctx.options;
    if (uniqueKeys === false)
      return false;
    const isEqual = typeof uniqueKeys === "function" ? uniqueKeys : (a, b) => a === b || identity.isScalar(a) && identity.isScalar(b) && a.value === b.value;
    return items.some((pair) => isEqual(pair.key, search));
  }
  exports.mapIncludes = mapIncludes;
});

// node_modules/yaml/dist/compose/resolve-block-map.js
var require_resolve_block_map = __commonJS(function(exports) {
  var Pair = require_Pair();
  var YAMLMap = require_YAMLMap();
  var resolveProps = require_resolve_props();
  var utilContainsNewline = require_util_contains_newline();
  var utilFlowIndentCheck = require_util_flow_indent_check();
  var utilMapIncludes = require_util_map_includes();
  var startColMsg = "All mapping items must start at the same column";
  function resolveBlockMap({ composeNode, composeEmptyNode }, ctx, bm, onError, tag) {
    const NodeClass = tag?.nodeClass ?? YAMLMap.YAMLMap;
    const map = new NodeClass(ctx.schema);
    if (ctx.atRoot)
      ctx.atRoot = false;
    let offset = bm.offset;
    let commentEnd = null;
    for (const collItem of bm.items) {
      const { start, key, sep, value } = collItem;
      const keyProps = resolveProps.resolveProps(start, {
        indicator: "explicit-key-ind",
        next: key ?? sep?.[0],
        offset,
        onError,
        parentIndent: bm.indent,
        startOnNewline: true
      });
      const implicitKey = !keyProps.found;
      if (implicitKey) {
        if (key) {
          if (key.type === "block-seq")
            onError(offset, "BLOCK_AS_IMPLICIT_KEY", "A block sequence may not be used as an implicit map key");
          else if ("indent" in key && key.indent !== bm.indent)
            onError(offset, "BAD_INDENT", startColMsg);
        }
        if (!keyProps.anchor && !keyProps.tag && !sep) {
          commentEnd = keyProps.end;
          if (keyProps.comment) {
            if (map.comment)
              map.comment += `
` + keyProps.comment;
            else
              map.comment = keyProps.comment;
          }
          continue;
        }
        if (keyProps.newlineAfterProp || utilContainsNewline.containsNewline(key)) {
          onError(key ?? start[start.length - 1], "MULTILINE_IMPLICIT_KEY", "Implicit keys need to be on a single line");
        }
      } else if (keyProps.found?.indent !== bm.indent) {
        onError(offset, "BAD_INDENT", startColMsg);
      }
      ctx.atKey = true;
      const keyStart = keyProps.end;
      const keyNode = key ? composeNode(ctx, key, keyProps, onError) : composeEmptyNode(ctx, keyStart, start, null, keyProps, onError);
      if (ctx.schema.compat)
        utilFlowIndentCheck.flowIndentCheck(bm.indent, key, onError);
      ctx.atKey = false;
      if (utilMapIncludes.mapIncludes(ctx, map.items, keyNode))
        onError(keyStart, "DUPLICATE_KEY", "Map keys must be unique");
      const valueProps = resolveProps.resolveProps(sep ?? [], {
        indicator: "map-value-ind",
        next: value,
        offset: keyNode.range[2],
        onError,
        parentIndent: bm.indent,
        startOnNewline: !key || key.type === "block-scalar"
      });
      offset = valueProps.end;
      if (valueProps.found) {
        if (implicitKey) {
          if (value?.type === "block-map" && !valueProps.hasNewline)
            onError(offset, "BLOCK_AS_IMPLICIT_KEY", "Nested mappings are not allowed in compact mappings");
          if (ctx.options.strict && keyProps.start < valueProps.found.offset - 1024)
            onError(keyNode.range, "KEY_OVER_1024_CHARS", "The : indicator must be at most 1024 chars after the start of an implicit block mapping key");
        }
        const valueNode = value ? composeNode(ctx, value, valueProps, onError) : composeEmptyNode(ctx, offset, sep, null, valueProps, onError);
        if (ctx.schema.compat)
          utilFlowIndentCheck.flowIndentCheck(bm.indent, value, onError);
        offset = valueNode.range[2];
        const pair = new Pair.Pair(keyNode, valueNode);
        if (ctx.options.keepSourceTokens)
          pair.srcToken = collItem;
        map.items.push(pair);
      } else {
        if (implicitKey)
          onError(keyNode.range, "MISSING_CHAR", "Implicit map keys need to be followed by map values");
        if (valueProps.comment) {
          if (keyNode.comment)
            keyNode.comment += `
` + valueProps.comment;
          else
            keyNode.comment = valueProps.comment;
        }
        const pair = new Pair.Pair(keyNode);
        if (ctx.options.keepSourceTokens)
          pair.srcToken = collItem;
        map.items.push(pair);
      }
    }
    if (commentEnd && commentEnd < offset)
      onError(commentEnd, "IMPOSSIBLE", "Map comment with trailing content");
    map.range = [bm.offset, offset, commentEnd ?? offset];
    return map;
  }
  exports.resolveBlockMap = resolveBlockMap;
});

// node_modules/yaml/dist/compose/resolve-block-seq.js
var require_resolve_block_seq = __commonJS(function(exports) {
  var YAMLSeq = require_YAMLSeq();
  var resolveProps = require_resolve_props();
  var utilFlowIndentCheck = require_util_flow_indent_check();
  function resolveBlockSeq({ composeNode, composeEmptyNode }, ctx, bs, onError, tag) {
    const NodeClass = tag?.nodeClass ?? YAMLSeq.YAMLSeq;
    const seq = new NodeClass(ctx.schema);
    if (ctx.atRoot)
      ctx.atRoot = false;
    if (ctx.atKey)
      ctx.atKey = false;
    let offset = bs.offset;
    let commentEnd = null;
    for (const { start, value } of bs.items) {
      const props = resolveProps.resolveProps(start, {
        indicator: "seq-item-ind",
        next: value,
        offset,
        onError,
        parentIndent: bs.indent,
        startOnNewline: true
      });
      if (!props.found) {
        if (props.anchor || props.tag || value) {
          if (value && value.type === "block-seq")
            onError(props.end, "BAD_INDENT", "All sequence items must start at the same column");
          else
            onError(offset, "MISSING_CHAR", "Sequence item without - indicator");
        } else {
          commentEnd = props.end;
          if (props.comment)
            seq.comment = props.comment;
          continue;
        }
      }
      const node = value ? composeNode(ctx, value, props, onError) : composeEmptyNode(ctx, props.end, start, null, props, onError);
      if (ctx.schema.compat)
        utilFlowIndentCheck.flowIndentCheck(bs.indent, value, onError);
      offset = node.range[2];
      seq.items.push(node);
    }
    seq.range = [bs.offset, offset, commentEnd ?? offset];
    return seq;
  }
  exports.resolveBlockSeq = resolveBlockSeq;
});

// node_modules/yaml/dist/compose/resolve-end.js
var require_resolve_end = __commonJS(function(exports) {
  function resolveEnd(end, offset, reqSpace, onError) {
    let comment = "";
    if (end) {
      let hasSpace = false;
      let sep = "";
      for (const token of end) {
        const { source, type } = token;
        switch (type) {
          case "space":
            hasSpace = true;
            break;
          case "comment": {
            if (reqSpace && !hasSpace)
              onError(token, "MISSING_CHAR", "Comments must be separated from other tokens by white space characters");
            const cb = source.substring(1) || " ";
            if (!comment)
              comment = cb;
            else
              comment += sep + cb;
            sep = "";
            break;
          }
          case "newline":
            if (comment)
              sep += source;
            hasSpace = true;
            break;
          default:
            onError(token, "UNEXPECTED_TOKEN", `Unexpected ${type} at node end`);
        }
        offset += source.length;
      }
    }
    return { comment, offset };
  }
  exports.resolveEnd = resolveEnd;
});

// node_modules/yaml/dist/compose/resolve-flow-collection.js
var require_resolve_flow_collection = __commonJS(function(exports) {
  var identity = require_identity();
  var Pair = require_Pair();
  var YAMLMap = require_YAMLMap();
  var YAMLSeq = require_YAMLSeq();
  var resolveEnd = require_resolve_end();
  var resolveProps = require_resolve_props();
  var utilContainsNewline = require_util_contains_newline();
  var utilMapIncludes = require_util_map_includes();
  var blockMsg = "Block collections are not allowed within flow collections";
  var isBlock = (token) => token && (token.type === "block-map" || token.type === "block-seq");
  function resolveFlowCollection({ composeNode, composeEmptyNode }, ctx, fc, onError, tag) {
    const isMap = fc.start.source === "{";
    const fcName = isMap ? "flow map" : "flow sequence";
    const NodeClass = tag?.nodeClass ?? (isMap ? YAMLMap.YAMLMap : YAMLSeq.YAMLSeq);
    const coll = new NodeClass(ctx.schema);
    coll.flow = true;
    const atRoot = ctx.atRoot;
    if (atRoot)
      ctx.atRoot = false;
    if (ctx.atKey)
      ctx.atKey = false;
    let offset = fc.offset + fc.start.source.length;
    for (let i = 0;i < fc.items.length; ++i) {
      const collItem = fc.items[i];
      const { start, key, sep, value } = collItem;
      const props = resolveProps.resolveProps(start, {
        flow: fcName,
        indicator: "explicit-key-ind",
        next: key ?? sep?.[0],
        offset,
        onError,
        parentIndent: fc.indent,
        startOnNewline: false
      });
      if (!props.found) {
        if (!props.anchor && !props.tag && !sep && !value) {
          if (i === 0 && props.comma)
            onError(props.comma, "UNEXPECTED_TOKEN", `Unexpected , in ${fcName}`);
          else if (i < fc.items.length - 1)
            onError(props.start, "UNEXPECTED_TOKEN", `Unexpected empty item in ${fcName}`);
          if (props.comment) {
            if (coll.comment)
              coll.comment += `
` + props.comment;
            else
              coll.comment = props.comment;
          }
          offset = props.end;
          continue;
        }
        if (!isMap && ctx.options.strict && utilContainsNewline.containsNewline(key))
          onError(key, "MULTILINE_IMPLICIT_KEY", "Implicit keys of flow sequence pairs need to be on a single line");
      }
      if (i === 0) {
        if (props.comma)
          onError(props.comma, "UNEXPECTED_TOKEN", `Unexpected , in ${fcName}`);
      } else {
        if (!props.comma)
          onError(props.start, "MISSING_CHAR", `Missing , between ${fcName} items`);
        if (props.comment) {
          let prevItemComment = "";
          loop:
            for (const st of start) {
              switch (st.type) {
                case "comma":
                case "space":
                  break;
                case "comment":
                  prevItemComment = st.source.substring(1);
                  break loop;
                default:
                  break loop;
              }
            }
          if (prevItemComment) {
            let prev = coll.items[coll.items.length - 1];
            if (identity.isPair(prev))
              prev = prev.value ?? prev.key;
            if (prev.comment)
              prev.comment += `
` + prevItemComment;
            else
              prev.comment = prevItemComment;
            props.comment = props.comment.substring(prevItemComment.length + 1);
          }
        }
      }
      if (!isMap && !sep && !props.found) {
        const valueNode = value ? composeNode(ctx, value, props, onError) : composeEmptyNode(ctx, props.end, sep, null, props, onError);
        coll.items.push(valueNode);
        offset = valueNode.range[2];
        if (isBlock(value))
          onError(valueNode.range, "BLOCK_IN_FLOW", blockMsg);
      } else {
        ctx.atKey = true;
        const keyStart = props.end;
        const keyNode = key ? composeNode(ctx, key, props, onError) : composeEmptyNode(ctx, keyStart, start, null, props, onError);
        if (isBlock(key))
          onError(keyNode.range, "BLOCK_IN_FLOW", blockMsg);
        ctx.atKey = false;
        const valueProps = resolveProps.resolveProps(sep ?? [], {
          flow: fcName,
          indicator: "map-value-ind",
          next: value,
          offset: keyNode.range[2],
          onError,
          parentIndent: fc.indent,
          startOnNewline: false
        });
        if (valueProps.found) {
          if (!isMap && !props.found && ctx.options.strict) {
            if (sep)
              for (const st of sep) {
                if (st === valueProps.found)
                  break;
                if (st.type === "newline") {
                  onError(st, "MULTILINE_IMPLICIT_KEY", "Implicit keys of flow sequence pairs need to be on a single line");
                  break;
                }
              }
            if (props.start < valueProps.found.offset - 1024)
              onError(valueProps.found, "KEY_OVER_1024_CHARS", "The : indicator must be at most 1024 chars after the start of an implicit flow sequence key");
          }
        } else if (value) {
          if ("source" in value && value.source && value.source[0] === ":")
            onError(value, "MISSING_CHAR", `Missing space after : in ${fcName}`);
          else
            onError(valueProps.start, "MISSING_CHAR", `Missing , or : between ${fcName} items`);
        }
        const valueNode = value ? composeNode(ctx, value, valueProps, onError) : valueProps.found ? composeEmptyNode(ctx, valueProps.end, sep, null, valueProps, onError) : null;
        if (valueNode) {
          if (isBlock(value))
            onError(valueNode.range, "BLOCK_IN_FLOW", blockMsg);
        } else if (valueProps.comment) {
          if (keyNode.comment)
            keyNode.comment += `
` + valueProps.comment;
          else
            keyNode.comment = valueProps.comment;
        }
        const pair = new Pair.Pair(keyNode, valueNode);
        if (ctx.options.keepSourceTokens)
          pair.srcToken = collItem;
        if (isMap) {
          const map = coll;
          if (utilMapIncludes.mapIncludes(ctx, map.items, keyNode))
            onError(keyStart, "DUPLICATE_KEY", "Map keys must be unique");
          map.items.push(pair);
        } else {
          const map = new YAMLMap.YAMLMap(ctx.schema);
          map.flow = true;
          map.items.push(pair);
          const endRange = (valueNode ?? keyNode).range;
          map.range = [keyNode.range[0], endRange[1], endRange[2]];
          coll.items.push(map);
        }
        offset = valueNode ? valueNode.range[2] : valueProps.end;
      }
    }
    const expectedEnd = isMap ? "}" : "]";
    const [ce, ...ee] = fc.end;
    let cePos = offset;
    if (ce && ce.source === expectedEnd)
      cePos = ce.offset + ce.source.length;
    else {
      const name = fcName[0].toUpperCase() + fcName.substring(1);
      const msg = atRoot ? `${name} must end with a ${expectedEnd}` : `${name} in block collection must be sufficiently indented and end with a ${expectedEnd}`;
      onError(offset, atRoot ? "MISSING_CHAR" : "BAD_INDENT", msg);
      if (ce && ce.source.length !== 1)
        ee.unshift(ce);
    }
    if (ee.length > 0) {
      const end = resolveEnd.resolveEnd(ee, cePos, ctx.options.strict, onError);
      if (end.comment) {
        if (coll.comment)
          coll.comment += `
` + end.comment;
        else
          coll.comment = end.comment;
      }
      coll.range = [fc.offset, cePos, end.offset];
    } else {
      coll.range = [fc.offset, cePos, cePos];
    }
    return coll;
  }
  exports.resolveFlowCollection = resolveFlowCollection;
});

// node_modules/yaml/dist/compose/compose-collection.js
var require_compose_collection = __commonJS(function(exports) {
  var identity = require_identity();
  var Scalar = require_Scalar();
  var YAMLMap = require_YAMLMap();
  var YAMLSeq = require_YAMLSeq();
  var resolveBlockMap = require_resolve_block_map();
  var resolveBlockSeq = require_resolve_block_seq();
  var resolveFlowCollection = require_resolve_flow_collection();
  function resolveCollection(CN, ctx, token, onError, tagName, tag) {
    const coll = token.type === "block-map" ? resolveBlockMap.resolveBlockMap(CN, ctx, token, onError, tag) : token.type === "block-seq" ? resolveBlockSeq.resolveBlockSeq(CN, ctx, token, onError, tag) : resolveFlowCollection.resolveFlowCollection(CN, ctx, token, onError, tag);
    const Coll = coll.constructor;
    if (tagName === "!" || tagName === Coll.tagName) {
      coll.tag = Coll.tagName;
      return coll;
    }
    if (tagName)
      coll.tag = tagName;
    return coll;
  }
  function composeCollection(CN, ctx, token, props, onError) {
    const tagToken = props.tag;
    const tagName = !tagToken ? null : ctx.directives.tagName(tagToken.source, (msg) => onError(tagToken, "TAG_RESOLVE_FAILED", msg));
    if (token.type === "block-seq") {
      const { anchor, newlineAfterProp: nl } = props;
      const lastProp = anchor && tagToken ? anchor.offset > tagToken.offset ? anchor : tagToken : anchor ?? tagToken;
      if (lastProp && (!nl || nl.offset < lastProp.offset)) {
        const message = "Missing newline after block sequence props";
        onError(lastProp, "MISSING_CHAR", message);
      }
    }
    const expType = token.type === "block-map" ? "map" : token.type === "block-seq" ? "seq" : token.start.source === "{" ? "map" : "seq";
    if (!tagToken || !tagName || tagName === "!" || tagName === YAMLMap.YAMLMap.tagName && expType === "map" || tagName === YAMLSeq.YAMLSeq.tagName && expType === "seq") {
      return resolveCollection(CN, ctx, token, onError, tagName);
    }
    let tag = ctx.schema.tags.find((t) => t.tag === tagName && t.collection === expType);
    if (!tag) {
      const kt = ctx.schema.knownTags[tagName];
      if (kt && kt.collection === expType) {
        ctx.schema.tags.push(Object.assign({}, kt, { default: false }));
        tag = kt;
      } else {
        if (kt) {
          onError(tagToken, "BAD_COLLECTION_TYPE", `${kt.tag} used for ${expType} collection, but expects ${kt.collection ?? "scalar"}`, true);
        } else {
          onError(tagToken, "TAG_RESOLVE_FAILED", `Unresolved tag: ${tagName}`, true);
        }
        return resolveCollection(CN, ctx, token, onError, tagName);
      }
    }
    const coll = resolveCollection(CN, ctx, token, onError, tagName, tag);
    const res = tag.resolve?.(coll, (msg) => onError(tagToken, "TAG_RESOLVE_FAILED", msg), ctx.options) ?? coll;
    const node = identity.isNode(res) ? res : new Scalar.Scalar(res);
    node.range = coll.range;
    node.tag = tagName;
    if (tag?.format)
      node.format = tag.format;
    return node;
  }
  exports.composeCollection = composeCollection;
});

// node_modules/yaml/dist/compose/resolve-block-scalar.js
var require_resolve_block_scalar = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  function resolveBlockScalar(ctx, scalar, onError) {
    const start = scalar.offset;
    const header = parseBlockScalarHeader(scalar, ctx.options.strict, onError);
    if (!header)
      return { value: "", type: null, comment: "", range: [start, start, start] };
    const type = header.mode === ">" ? Scalar.Scalar.BLOCK_FOLDED : Scalar.Scalar.BLOCK_LITERAL;
    const lines = scalar.source ? splitLines(scalar.source) : [];
    let chompStart = lines.length;
    for (let i = lines.length - 1;i >= 0; --i) {
      const content = lines[i][1];
      if (content === "" || content === "\r")
        chompStart = i;
      else
        break;
    }
    if (chompStart === 0) {
      const value = header.chomp === "+" && lines.length > 0 ? `
`.repeat(Math.max(1, lines.length - 1)) : "";
      let end = start + header.length;
      if (scalar.source)
        end += scalar.source.length;
      return { value, type, comment: header.comment, range: [start, end, end] };
    }
    let trimIndent = scalar.indent + header.indent;
    let offset = scalar.offset + header.length;
    let contentStart = 0;
    for (let i = 0;i < chompStart; ++i) {
      const [indent, content] = lines[i];
      if (content === "" || content === "\r") {
        if (header.indent === 0 && indent.length > trimIndent)
          trimIndent = indent.length;
      } else {
        if (indent.length < trimIndent) {
          const message = "Block scalars with more-indented leading empty lines must use an explicit indentation indicator";
          onError(offset + indent.length, "MISSING_CHAR", message);
        }
        if (header.indent === 0)
          trimIndent = indent.length;
        contentStart = i;
        if (trimIndent === 0 && !ctx.atRoot) {
          const message = "Block scalar values in collections must be indented";
          onError(offset, "BAD_INDENT", message);
        }
        break;
      }
      offset += indent.length + content.length + 1;
    }
    for (let i = lines.length - 1;i >= chompStart; --i) {
      if (lines[i][0].length > trimIndent)
        chompStart = i + 1;
    }
    let value = "";
    let sep = "";
    let prevMoreIndented = false;
    for (let i = 0;i < contentStart; ++i)
      value += lines[i][0].slice(trimIndent) + `
`;
    for (let i = contentStart;i < chompStart; ++i) {
      let [indent, content] = lines[i];
      offset += indent.length + content.length + 1;
      const crlf = content[content.length - 1] === "\r";
      if (crlf)
        content = content.slice(0, -1);
      if (content && indent.length < trimIndent) {
        const src = header.indent ? "explicit indentation indicator" : "first line";
        const message = `Block scalar lines must not be less indented than their ${src}`;
        onError(offset - content.length - (crlf ? 2 : 1), "BAD_INDENT", message);
        indent = "";
      }
      if (type === Scalar.Scalar.BLOCK_LITERAL) {
        value += sep + indent.slice(trimIndent) + content;
        sep = `
`;
      } else if (indent.length > trimIndent || content[0] === "\t") {
        if (sep === " ")
          sep = `
`;
        else if (!prevMoreIndented && sep === `
`)
          sep = `

`;
        value += sep + indent.slice(trimIndent) + content;
        sep = `
`;
        prevMoreIndented = true;
      } else if (content === "") {
        if (sep === `
`)
          value += `
`;
        else
          sep = `
`;
      } else {
        value += sep + content;
        sep = " ";
        prevMoreIndented = false;
      }
    }
    switch (header.chomp) {
      case "-":
        break;
      case "+":
        for (let i = chompStart;i < lines.length; ++i)
          value += `
` + lines[i][0].slice(trimIndent);
        if (value[value.length - 1] !== `
`)
          value += `
`;
        break;
      default:
        value += `
`;
    }
    const end = start + header.length + scalar.source.length;
    return { value, type, comment: header.comment, range: [start, end, end] };
  }
  function parseBlockScalarHeader({ offset, props }, strict, onError) {
    if (props[0].type !== "block-scalar-header") {
      onError(props[0], "IMPOSSIBLE", "Block scalar header not found");
      return null;
    }
    const { source } = props[0];
    const mode = source[0];
    let indent = 0;
    let chomp = "";
    let error = -1;
    for (let i = 1;i < source.length; ++i) {
      const ch = source[i];
      if (!chomp && (ch === "-" || ch === "+"))
        chomp = ch;
      else {
        const n = Number(ch);
        if (!indent && n)
          indent = n;
        else if (error === -1)
          error = offset + i;
      }
    }
    if (error !== -1)
      onError(error, "UNEXPECTED_TOKEN", `Block scalar header includes extra characters: ${source}`);
    let hasSpace = false;
    let comment = "";
    let length = source.length;
    for (let i = 1;i < props.length; ++i) {
      const token = props[i];
      switch (token.type) {
        case "space":
          hasSpace = true;
        case "newline":
          length += token.source.length;
          break;
        case "comment":
          if (strict && !hasSpace) {
            const message = "Comments must be separated from other tokens by white space characters";
            onError(token, "MISSING_CHAR", message);
          }
          length += token.source.length;
          comment = token.source.substring(1);
          break;
        case "error":
          onError(token, "UNEXPECTED_TOKEN", token.message);
          length += token.source.length;
          break;
        default: {
          const message = `Unexpected token in block scalar header: ${token.type}`;
          onError(token, "UNEXPECTED_TOKEN", message);
          const ts = token.source;
          if (ts && typeof ts === "string")
            length += ts.length;
        }
      }
    }
    return { mode, indent, chomp, comment, length };
  }
  function splitLines(source) {
    const split = source.split(/\n( *)/);
    const first = split[0];
    const m = first.match(/^( *)/);
    const line0 = m?.[1] ? [m[1], first.slice(m[1].length)] : ["", first];
    const lines = [line0];
    for (let i = 1;i < split.length; i += 2)
      lines.push([split[i], split[i + 1]]);
    return lines;
  }
  exports.resolveBlockScalar = resolveBlockScalar;
});

// node_modules/yaml/dist/compose/resolve-flow-scalar.js
var require_resolve_flow_scalar = __commonJS(function(exports) {
  var Scalar = require_Scalar();
  var resolveEnd = require_resolve_end();
  function resolveFlowScalar(scalar, strict, onError) {
    const { offset, type, source, end } = scalar;
    let _type;
    let value;
    const _onError = (rel, code, msg) => onError(offset + rel, code, msg);
    switch (type) {
      case "scalar":
        _type = Scalar.Scalar.PLAIN;
        value = plainValue(source, _onError);
        break;
      case "single-quoted-scalar":
        _type = Scalar.Scalar.QUOTE_SINGLE;
        value = singleQuotedValue(source, _onError);
        break;
      case "double-quoted-scalar":
        _type = Scalar.Scalar.QUOTE_DOUBLE;
        value = doubleQuotedValue(source, _onError);
        break;
      default:
        onError(scalar, "UNEXPECTED_TOKEN", `Expected a flow scalar value, but found: ${type}`);
        return {
          value: "",
          type: null,
          comment: "",
          range: [offset, offset + source.length, offset + source.length]
        };
    }
    const valueEnd = offset + source.length;
    const re = resolveEnd.resolveEnd(end, valueEnd, strict, onError);
    return {
      value,
      type: _type,
      comment: re.comment,
      range: [offset, valueEnd, re.offset]
    };
  }
  function plainValue(source, onError) {
    let badChar = "";
    switch (source[0]) {
      case "\t":
        badChar = "a tab character";
        break;
      case ",":
        badChar = "flow indicator character ,";
        break;
      case "%":
        badChar = "directive indicator character %";
        break;
      case "|":
      case ">": {
        badChar = `block scalar indicator ${source[0]}`;
        break;
      }
      case "@":
      case "`": {
        badChar = `reserved character ${source[0]}`;
        break;
      }
    }
    if (badChar)
      onError(0, "BAD_SCALAR_START", `Plain value cannot start with ${badChar}`);
    return foldLines(source);
  }
  function singleQuotedValue(source, onError) {
    if (source[source.length - 1] !== "'" || source.length === 1)
      onError(source.length, "MISSING_CHAR", "Missing closing 'quote");
    return foldLines(source.slice(1, -1)).replace(/''/g, "'");
  }
  function foldLines(source) {
    let first, line;
    try {
      first = new RegExp(`(.*?)(?<![ 	])[ 	]*\r?
`, "sy");
      line = new RegExp(`[ 	]*(.*?)(?:(?<![ 	])[ 	]*)?\r?
`, "sy");
    } catch {
      first = /(.*?)[ \t]*\r?\n/sy;
      line = /[ \t]*(.*?)[ \t]*\r?\n/sy;
    }
    let match = first.exec(source);
    if (!match)
      return source;
    let res = match[1];
    let sep = " ";
    let pos = first.lastIndex;
    line.lastIndex = pos;
    while (match = line.exec(source)) {
      if (match[1] === "") {
        if (sep === `
`)
          res += sep;
        else
          sep = `
`;
      } else {
        res += sep + match[1];
        sep = " ";
      }
      pos = line.lastIndex;
    }
    const last = /[ \t]*(.*)/sy;
    last.lastIndex = pos;
    match = last.exec(source);
    return res + sep + (match?.[1] ?? "");
  }
  function doubleQuotedValue(source, onError) {
    let res = "";
    for (let i = 1;i < source.length - 1; ++i) {
      const ch = source[i];
      if (ch === "\r" && source[i + 1] === `
`)
        continue;
      if (ch === `
`) {
        const { fold, offset } = foldNewline(source, i);
        res += fold;
        i = offset;
      } else if (ch === "\\") {
        let next = source[++i];
        const cc = escapeCodes[next];
        if (cc)
          res += cc;
        else if (next === `
`) {
          next = source[i + 1];
          while (next === " " || next === "\t")
            next = source[++i + 1];
        } else if (next === "\r" && source[i + 1] === `
`) {
          next = source[++i + 1];
          while (next === " " || next === "\t")
            next = source[++i + 1];
        } else if (next === "x" || next === "u" || next === "U") {
          const length = { x: 2, u: 4, U: 8 }[next];
          res += parseCharCode(source, i + 1, length, onError);
          i += length;
        } else {
          const raw = source.substr(i - 1, 2);
          onError(i - 1, "BAD_DQ_ESCAPE", `Invalid escape sequence ${raw}`);
          res += raw;
        }
      } else if (ch === " " || ch === "\t") {
        const wsStart = i;
        let next = source[i + 1];
        while (next === " " || next === "\t")
          next = source[++i + 1];
        if (next !== `
` && !(next === "\r" && source[i + 2] === `
`))
          res += i > wsStart ? source.slice(wsStart, i + 1) : ch;
      } else {
        res += ch;
      }
    }
    if (source[source.length - 1] !== '"' || source.length === 1)
      onError(source.length, "MISSING_CHAR", 'Missing closing "quote');
    return res;
  }
  function foldNewline(source, offset) {
    let fold = "";
    let ch = source[offset + 1];
    while (ch === " " || ch === "\t" || ch === `
` || ch === "\r") {
      if (ch === "\r" && source[offset + 2] !== `
`)
        break;
      if (ch === `
`)
        fold += `
`;
      offset += 1;
      ch = source[offset + 1];
    }
    if (!fold)
      fold = " ";
    return { fold, offset };
  }
  var escapeCodes = {
    "0": "\x00",
    a: "\x07",
    b: "\b",
    e: "\x1B",
    f: "\f",
    n: `
`,
    r: "\r",
    t: "\t",
    v: "\v",
    N: "",
    _: " ",
    L: "\u2028",
    P: "\u2029",
    " ": " ",
    '"': '"',
    "/": "/",
    "\\": "\\",
    "\t": "\t"
  };
  function parseCharCode(source, offset, length, onError) {
    const cc = source.substr(offset, length);
    const ok = cc.length === length && /^[0-9a-fA-F]+$/.test(cc);
    const code = ok ? parseInt(cc, 16) : NaN;
    if (isNaN(code)) {
      const raw = source.substr(offset - 2, length + 2);
      onError(offset - 2, "BAD_DQ_ESCAPE", `Invalid escape sequence ${raw}`);
      return raw;
    }
    return String.fromCodePoint(code);
  }
  exports.resolveFlowScalar = resolveFlowScalar;
});

// node_modules/yaml/dist/compose/compose-scalar.js
var require_compose_scalar = __commonJS(function(exports) {
  var identity = require_identity();
  var Scalar = require_Scalar();
  var resolveBlockScalar = require_resolve_block_scalar();
  var resolveFlowScalar = require_resolve_flow_scalar();
  function composeScalar(ctx, token, tagToken, onError) {
    const { value, type, comment, range } = token.type === "block-scalar" ? resolveBlockScalar.resolveBlockScalar(ctx, token, onError) : resolveFlowScalar.resolveFlowScalar(token, ctx.options.strict, onError);
    const tagName = tagToken ? ctx.directives.tagName(tagToken.source, (msg) => onError(tagToken, "TAG_RESOLVE_FAILED", msg)) : null;
    let tag;
    if (ctx.options.stringKeys && ctx.atKey) {
      tag = ctx.schema[identity.SCALAR];
    } else if (tagName)
      tag = findScalarTagByName(ctx.schema, value, tagName, tagToken, onError);
    else if (token.type === "scalar")
      tag = findScalarTagByTest(ctx, value, token, onError);
    else
      tag = ctx.schema[identity.SCALAR];
    let scalar;
    try {
      const res = tag.resolve(value, (msg) => onError(tagToken ?? token, "TAG_RESOLVE_FAILED", msg), ctx.options);
      scalar = identity.isScalar(res) ? res : new Scalar.Scalar(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      onError(tagToken ?? token, "TAG_RESOLVE_FAILED", msg);
      scalar = new Scalar.Scalar(value);
    }
    scalar.range = range;
    scalar.source = value;
    if (type)
      scalar.type = type;
    if (tagName)
      scalar.tag = tagName;
    if (tag.format)
      scalar.format = tag.format;
    if (comment)
      scalar.comment = comment;
    return scalar;
  }
  function findScalarTagByName(schema, value, tagName, tagToken, onError) {
    if (tagName === "!")
      return schema[identity.SCALAR];
    const matchWithTest = [];
    for (const tag of schema.tags) {
      if (!tag.collection && tag.tag === tagName) {
        if (tag.default && tag.test)
          matchWithTest.push(tag);
        else
          return tag;
      }
    }
    for (const tag of matchWithTest)
      if (tag.test?.test(value))
        return tag;
    const kt = schema.knownTags[tagName];
    if (kt && !kt.collection) {
      schema.tags.push(Object.assign({}, kt, { default: false, test: undefined }));
      return kt;
    }
    onError(tagToken, "TAG_RESOLVE_FAILED", `Unresolved tag: ${tagName}`, tagName !== "tag:yaml.org,2002:str");
    return schema[identity.SCALAR];
  }
  function findScalarTagByTest({ atKey, directives, schema }, value, token, onError) {
    const tag = schema.tags.find((tag) => (tag.default === true || atKey && tag.default === "key") && tag.test?.test(value)) || schema[identity.SCALAR];
    if (schema.compat) {
      const compat = schema.compat.find((tag) => tag.default && tag.test?.test(value)) ?? schema[identity.SCALAR];
      if (tag.tag !== compat.tag) {
        const ts = directives.tagString(tag.tag);
        const cs = directives.tagString(compat.tag);
        const msg = `Value may be parsed as either ${ts} or ${cs}`;
        onError(token, "TAG_RESOLVE_FAILED", msg, true);
      }
    }
    return tag;
  }
  exports.composeScalar = composeScalar;
});

// node_modules/yaml/dist/compose/util-empty-scalar-position.js
var require_util_empty_scalar_position = __commonJS(function(exports) {
  function emptyScalarPosition(offset, before, pos) {
    if (before) {
      pos ?? (pos = before.length);
      for (let i = pos - 1;i >= 0; --i) {
        let st = before[i];
        switch (st.type) {
          case "space":
          case "comment":
          case "newline":
            offset -= st.source.length;
            continue;
        }
        st = before[++i];
        while (st?.type === "space") {
          offset += st.source.length;
          st = before[++i];
        }
        break;
      }
    }
    return offset;
  }
  exports.emptyScalarPosition = emptyScalarPosition;
});

// node_modules/yaml/dist/compose/compose-node.js
var require_compose_node = __commonJS(function(exports) {
  var Alias = require_Alias();
  var identity = require_identity();
  var composeCollection = require_compose_collection();
  var composeScalar = require_compose_scalar();
  var resolveEnd = require_resolve_end();
  var utilEmptyScalarPosition = require_util_empty_scalar_position();
  var CN = { composeNode, composeEmptyNode };
  function composeNode(ctx, token, props, onError) {
    const atKey = ctx.atKey;
    const { spaceBefore, comment, anchor, tag } = props;
    let node;
    let isSrcToken = true;
    switch (token.type) {
      case "alias":
        node = composeAlias(ctx, token, onError);
        if (anchor || tag)
          onError(token, "ALIAS_PROPS", "An alias node must not specify any properties");
        break;
      case "scalar":
      case "single-quoted-scalar":
      case "double-quoted-scalar":
      case "block-scalar":
        node = composeScalar.composeScalar(ctx, token, tag, onError);
        if (anchor)
          node.anchor = anchor.source.substring(1);
        break;
      case "block-map":
      case "block-seq":
      case "flow-collection":
        node = composeCollection.composeCollection(CN, ctx, token, props, onError);
        if (anchor)
          node.anchor = anchor.source.substring(1);
        break;
      default: {
        const message = token.type === "error" ? token.message : `Unsupported token (type: ${token.type})`;
        onError(token, "UNEXPECTED_TOKEN", message);
        node = composeEmptyNode(ctx, token.offset, undefined, null, props, onError);
        isSrcToken = false;
      }
    }
    if (anchor && node.anchor === "")
      onError(anchor, "BAD_ALIAS", "Anchor cannot be an empty string");
    if (atKey && ctx.options.stringKeys && (!identity.isScalar(node) || typeof node.value !== "string" || node.tag && node.tag !== "tag:yaml.org,2002:str")) {
      const msg = "With stringKeys, all keys must be strings";
      onError(tag ?? token, "NON_STRING_KEY", msg);
    }
    if (spaceBefore)
      node.spaceBefore = true;
    if (comment) {
      if (token.type === "scalar" && token.source === "")
        node.comment = comment;
      else
        node.commentBefore = comment;
    }
    if (ctx.options.keepSourceTokens && isSrcToken)
      node.srcToken = token;
    return node;
  }
  function composeEmptyNode(ctx, offset, before, pos, { spaceBefore, comment, anchor, tag, end }, onError) {
    const token = {
      type: "scalar",
      offset: utilEmptyScalarPosition.emptyScalarPosition(offset, before, pos),
      indent: -1,
      source: ""
    };
    const node = composeScalar.composeScalar(ctx, token, tag, onError);
    if (anchor) {
      node.anchor = anchor.source.substring(1);
      if (node.anchor === "")
        onError(anchor, "BAD_ALIAS", "Anchor cannot be an empty string");
    }
    if (spaceBefore)
      node.spaceBefore = true;
    if (comment) {
      node.comment = comment;
      node.range[2] = end;
    }
    return node;
  }
  function composeAlias({ options }, { offset, source, end }, onError) {
    const alias = new Alias.Alias(source.substring(1));
    if (alias.source === "")
      onError(offset, "BAD_ALIAS", "Alias cannot be an empty string");
    if (alias.source.endsWith(":"))
      onError(offset + source.length - 1, "BAD_ALIAS", "Alias ending in : is ambiguous", true);
    const valueEnd = offset + source.length;
    const re = resolveEnd.resolveEnd(end, valueEnd, options.strict, onError);
    alias.range = [offset, valueEnd, re.offset];
    if (re.comment)
      alias.comment = re.comment;
    return alias;
  }
  exports.composeEmptyNode = composeEmptyNode;
  exports.composeNode = composeNode;
});

// node_modules/yaml/dist/compose/compose-doc.js
var require_compose_doc = __commonJS(function(exports) {
  var Document = require_Document();
  var composeNode = require_compose_node();
  var resolveEnd = require_resolve_end();
  var resolveProps = require_resolve_props();
  function composeDoc(options, directives, { offset, start, value, end }, onError) {
    const opts = Object.assign({ _directives: directives }, options);
    const doc = new Document.Document(undefined, opts);
    const ctx = {
      atKey: false,
      atRoot: true,
      directives: doc.directives,
      options: doc.options,
      schema: doc.schema
    };
    const props = resolveProps.resolveProps(start, {
      indicator: "doc-start",
      next: value ?? end?.[0],
      offset,
      onError,
      parentIndent: 0,
      startOnNewline: true
    });
    if (props.found) {
      doc.directives.docStart = true;
      if (value && (value.type === "block-map" || value.type === "block-seq") && !props.hasNewline)
        onError(props.end, "MISSING_CHAR", "Block collection cannot start on same line with directives-end marker");
    }
    doc.contents = value ? composeNode.composeNode(ctx, value, props, onError) : composeNode.composeEmptyNode(ctx, props.end, start, null, props, onError);
    const contentEnd = doc.contents.range[2];
    const re = resolveEnd.resolveEnd(end, contentEnd, false, onError);
    if (re.comment)
      doc.comment = re.comment;
    doc.range = [offset, contentEnd, re.offset];
    return doc;
  }
  exports.composeDoc = composeDoc;
});

// node_modules/yaml/dist/compose/composer.js
var require_composer = __commonJS(function(exports) {
  var node_process = __require("process");
  var directives = require_directives();
  var Document = require_Document();
  var errors = require_errors();
  var identity = require_identity();
  var composeDoc = require_compose_doc();
  var resolveEnd = require_resolve_end();
  function getErrorPos(src) {
    if (typeof src === "number")
      return [src, src + 1];
    if (Array.isArray(src))
      return src.length === 2 ? src : [src[0], src[1]];
    const { offset, source } = src;
    return [offset, offset + (typeof source === "string" ? source.length : 1)];
  }
  function parsePrelude(prelude) {
    let comment = "";
    let atComment = false;
    let afterEmptyLine = false;
    for (let i = 0;i < prelude.length; ++i) {
      const source = prelude[i];
      switch (source[0]) {
        case "#":
          comment += (comment === "" ? "" : afterEmptyLine ? `

` : `
`) + (source.substring(1) || " ");
          atComment = true;
          afterEmptyLine = false;
          break;
        case "%":
          if (prelude[i + 1]?.[0] !== "#")
            i += 1;
          atComment = false;
          break;
        default:
          if (!atComment)
            afterEmptyLine = true;
          atComment = false;
      }
    }
    return { comment, afterEmptyLine };
  }

  class Composer {
    constructor(options = {}) {
      this.doc = null;
      this.atDirectives = false;
      this.prelude = [];
      this.errors = [];
      this.warnings = [];
      this.onError = (source, code, message, warning) => {
        const pos = getErrorPos(source);
        if (warning)
          this.warnings.push(new errors.YAMLWarning(pos, code, message));
        else
          this.errors.push(new errors.YAMLParseError(pos, code, message));
      };
      this.directives = new directives.Directives({ version: options.version || "1.2" });
      this.options = options;
    }
    decorate(doc, afterDoc) {
      const { comment, afterEmptyLine } = parsePrelude(this.prelude);
      if (comment) {
        const dc = doc.contents;
        if (afterDoc) {
          doc.comment = doc.comment ? `${doc.comment}
${comment}` : comment;
        } else if (afterEmptyLine || doc.directives.docStart || !dc) {
          doc.commentBefore = comment;
        } else if (identity.isCollection(dc) && !dc.flow && dc.items.length > 0) {
          let it = dc.items[0];
          if (identity.isPair(it))
            it = it.key;
          const cb = it.commentBefore;
          it.commentBefore = cb ? `${comment}
${cb}` : comment;
        } else {
          const cb = dc.commentBefore;
          dc.commentBefore = cb ? `${comment}
${cb}` : comment;
        }
      }
      if (afterDoc) {
        Array.prototype.push.apply(doc.errors, this.errors);
        Array.prototype.push.apply(doc.warnings, this.warnings);
      } else {
        doc.errors = this.errors;
        doc.warnings = this.warnings;
      }
      this.prelude = [];
      this.errors = [];
      this.warnings = [];
    }
    streamInfo() {
      return {
        comment: parsePrelude(this.prelude).comment,
        directives: this.directives,
        errors: this.errors,
        warnings: this.warnings
      };
    }
    *compose(tokens, forceDoc = false, endOffset = -1) {
      for (const token of tokens)
        yield* this.next(token);
      yield* this.end(forceDoc, endOffset);
    }
    *next(token) {
      if (node_process.env.LOG_STREAM)
        console.dir(token, { depth: null });
      switch (token.type) {
        case "directive":
          this.directives.add(token.source, (offset, message, warning) => {
            const pos = getErrorPos(token);
            pos[0] += offset;
            this.onError(pos, "BAD_DIRECTIVE", message, warning);
          });
          this.prelude.push(token.source);
          this.atDirectives = true;
          break;
        case "document": {
          const doc = composeDoc.composeDoc(this.options, this.directives, token, this.onError);
          if (this.atDirectives && !doc.directives.docStart)
            this.onError(token, "MISSING_CHAR", "Missing directives-end/doc-start indicator line");
          this.decorate(doc, false);
          if (this.doc)
            yield this.doc;
          this.doc = doc;
          this.atDirectives = false;
          break;
        }
        case "byte-order-mark":
        case "space":
          break;
        case "comment":
        case "newline":
          this.prelude.push(token.source);
          break;
        case "error": {
          const msg = token.source ? `${token.message}: ${JSON.stringify(token.source)}` : token.message;
          const error = new errors.YAMLParseError(getErrorPos(token), "UNEXPECTED_TOKEN", msg);
          if (this.atDirectives || !this.doc)
            this.errors.push(error);
          else
            this.doc.errors.push(error);
          break;
        }
        case "doc-end": {
          if (!this.doc) {
            const msg = "Unexpected doc-end without preceding document";
            this.errors.push(new errors.YAMLParseError(getErrorPos(token), "UNEXPECTED_TOKEN", msg));
            break;
          }
          this.doc.directives.docEnd = true;
          const end = resolveEnd.resolveEnd(token.end, token.offset + token.source.length, this.doc.options.strict, this.onError);
          this.decorate(this.doc, true);
          if (end.comment) {
            const dc = this.doc.comment;
            this.doc.comment = dc ? `${dc}
${end.comment}` : end.comment;
          }
          this.doc.range[2] = end.offset;
          break;
        }
        default:
          this.errors.push(new errors.YAMLParseError(getErrorPos(token), "UNEXPECTED_TOKEN", `Unsupported token ${token.type}`));
      }
    }
    *end(forceDoc = false, endOffset = -1) {
      if (this.doc) {
        this.decorate(this.doc, true);
        yield this.doc;
        this.doc = null;
      } else if (forceDoc) {
        const opts = Object.assign({ _directives: this.directives }, this.options);
        const doc = new Document.Document(undefined, opts);
        if (this.atDirectives)
          this.onError(endOffset, "MISSING_CHAR", "Missing directives-end indicator line");
        doc.range = [0, endOffset, endOffset];
        this.decorate(doc, false);
        yield doc;
      }
    }
  }
  exports.Composer = Composer;
});

// node_modules/yaml/dist/parse/cst-scalar.js
var require_cst_scalar = __commonJS(function(exports) {
  var resolveBlockScalar = require_resolve_block_scalar();
  var resolveFlowScalar = require_resolve_flow_scalar();
  var errors = require_errors();
  var stringifyString = require_stringifyString();
  function resolveAsScalar(token, strict = true, onError) {
    if (token) {
      const _onError = (pos, code, message) => {
        const offset = typeof pos === "number" ? pos : Array.isArray(pos) ? pos[0] : pos.offset;
        if (onError)
          onError(offset, code, message);
        else
          throw new errors.YAMLParseError([offset, offset + 1], code, message);
      };
      switch (token.type) {
        case "scalar":
        case "single-quoted-scalar":
        case "double-quoted-scalar":
          return resolveFlowScalar.resolveFlowScalar(token, strict, _onError);
        case "block-scalar":
          return resolveBlockScalar.resolveBlockScalar({ options: { strict } }, token, _onError);
      }
    }
    return null;
  }
  function createScalarToken(value, context) {
    const { implicitKey = false, indent, inFlow = false, offset = -1, type = "PLAIN" } = context;
    const source = stringifyString.stringifyString({ type, value }, {
      implicitKey,
      indent: indent > 0 ? " ".repeat(indent) : "",
      inFlow,
      options: { blockQuote: true, lineWidth: -1 }
    });
    const end = context.end ?? [
      { type: "newline", offset: -1, indent, source: `
` }
    ];
    switch (source[0]) {
      case "|":
      case ">": {
        const he = source.indexOf(`
`);
        const head = source.substring(0, he);
        const body = source.substring(he + 1) + `
`;
        const props = [
          { type: "block-scalar-header", offset, indent, source: head }
        ];
        if (!addEndtoBlockProps(props, end))
          props.push({ type: "newline", offset: -1, indent, source: `
` });
        return { type: "block-scalar", offset, indent, props, source: body };
      }
      case '"':
        return { type: "double-quoted-scalar", offset, indent, source, end };
      case "'":
        return { type: "single-quoted-scalar", offset, indent, source, end };
      default:
        return { type: "scalar", offset, indent, source, end };
    }
  }
  function setScalarValue(token, value, context = {}) {
    let { afterKey = false, implicitKey = false, inFlow = false, type } = context;
    let indent = "indent" in token ? token.indent : null;
    if (afterKey && typeof indent === "number")
      indent += 2;
    if (!type)
      switch (token.type) {
        case "single-quoted-scalar":
          type = "QUOTE_SINGLE";
          break;
        case "double-quoted-scalar":
          type = "QUOTE_DOUBLE";
          break;
        case "block-scalar": {
          const header = token.props[0];
          if (header.type !== "block-scalar-header")
            throw new Error("Invalid block scalar header");
          type = header.source[0] === ">" ? "BLOCK_FOLDED" : "BLOCK_LITERAL";
          break;
        }
        default:
          type = "PLAIN";
      }
    const source = stringifyString.stringifyString({ type, value }, {
      implicitKey: implicitKey || indent === null,
      indent: indent !== null && indent > 0 ? " ".repeat(indent) : "",
      inFlow,
      options: { blockQuote: true, lineWidth: -1 }
    });
    switch (source[0]) {
      case "|":
      case ">":
        setBlockScalarValue(token, source);
        break;
      case '"':
        setFlowScalarValue(token, source, "double-quoted-scalar");
        break;
      case "'":
        setFlowScalarValue(token, source, "single-quoted-scalar");
        break;
      default:
        setFlowScalarValue(token, source, "scalar");
    }
  }
  function setBlockScalarValue(token, source) {
    const he = source.indexOf(`
`);
    const head = source.substring(0, he);
    const body = source.substring(he + 1) + `
`;
    if (token.type === "block-scalar") {
      const header = token.props[0];
      if (header.type !== "block-scalar-header")
        throw new Error("Invalid block scalar header");
      header.source = head;
      token.source = body;
    } else {
      const { offset } = token;
      const indent = "indent" in token ? token.indent : -1;
      const props = [
        { type: "block-scalar-header", offset, indent, source: head }
      ];
      if (!addEndtoBlockProps(props, "end" in token ? token.end : undefined))
        props.push({ type: "newline", offset: -1, indent, source: `
` });
      for (const key of Object.keys(token))
        if (key !== "type" && key !== "offset")
          delete token[key];
      Object.assign(token, { type: "block-scalar", indent, props, source: body });
    }
  }
  function addEndtoBlockProps(props, end) {
    if (end)
      for (const st of end)
        switch (st.type) {
          case "space":
          case "comment":
            props.push(st);
            break;
          case "newline":
            props.push(st);
            return true;
        }
    return false;
  }
  function setFlowScalarValue(token, source, type) {
    switch (token.type) {
      case "scalar":
      case "double-quoted-scalar":
      case "single-quoted-scalar":
        token.type = type;
        token.source = source;
        break;
      case "block-scalar": {
        const end = token.props.slice(1);
        let oa = source.length;
        if (token.props[0].type === "block-scalar-header")
          oa -= token.props[0].source.length;
        for (const tok of end)
          tok.offset += oa;
        delete token.props;
        Object.assign(token, { type, source, end });
        break;
      }
      case "block-map":
      case "block-seq": {
        const offset = token.offset + source.length;
        const nl = { type: "newline", offset, indent: token.indent, source: `
` };
        delete token.items;
        Object.assign(token, { type, source, end: [nl] });
        break;
      }
      default: {
        const indent = "indent" in token ? token.indent : -1;
        const end = "end" in token && Array.isArray(token.end) ? token.end.filter((st) => st.type === "space" || st.type === "comment" || st.type === "newline") : [];
        for (const key of Object.keys(token))
          if (key !== "type" && key !== "offset")
            delete token[key];
        Object.assign(token, { type, indent, source, end });
      }
    }
  }
  exports.createScalarToken = createScalarToken;
  exports.resolveAsScalar = resolveAsScalar;
  exports.setScalarValue = setScalarValue;
});

// node_modules/yaml/dist/parse/cst-stringify.js
var require_cst_stringify = __commonJS(function(exports) {
  var stringify = (cst) => ("type" in cst) ? stringifyToken(cst) : stringifyItem(cst);
  function stringifyToken(token) {
    switch (token.type) {
      case "block-scalar": {
        let res = "";
        for (const tok of token.props)
          res += stringifyToken(tok);
        return res + token.source;
      }
      case "block-map":
      case "block-seq": {
        let res = "";
        for (const item of token.items)
          res += stringifyItem(item);
        return res;
      }
      case "flow-collection": {
        let res = token.start.source;
        for (const item of token.items)
          res += stringifyItem(item);
        for (const st of token.end)
          res += st.source;
        return res;
      }
      case "document": {
        let res = stringifyItem(token);
        if (token.end)
          for (const st of token.end)
            res += st.source;
        return res;
      }
      default: {
        let res = token.source;
        if ("end" in token && token.end)
          for (const st of token.end)
            res += st.source;
        return res;
      }
    }
  }
  function stringifyItem({ start, key, sep, value }) {
    let res = "";
    for (const st of start)
      res += st.source;
    if (key)
      res += stringifyToken(key);
    if (sep)
      for (const st of sep)
        res += st.source;
    if (value)
      res += stringifyToken(value);
    return res;
  }
  exports.stringify = stringify;
});

// node_modules/yaml/dist/parse/cst-visit.js
var require_cst_visit = __commonJS(function(exports) {
  var BREAK = Symbol("break visit");
  var SKIP = Symbol("skip children");
  var REMOVE = Symbol("remove item");
  function visit(cst, visitor) {
    if ("type" in cst && cst.type === "document")
      cst = { start: cst.start, value: cst.value };
    _visit(Object.freeze([]), cst, visitor);
  }
  visit.BREAK = BREAK;
  visit.SKIP = SKIP;
  visit.REMOVE = REMOVE;
  visit.itemAtPath = (cst, path) => {
    let item = cst;
    for (const [field, index] of path) {
      const tok = item?.[field];
      if (tok && "items" in tok) {
        item = tok.items[index];
      } else
        return;
    }
    return item;
  };
  visit.parentCollection = (cst, path) => {
    const parent = visit.itemAtPath(cst, path.slice(0, -1));
    const field = path[path.length - 1][0];
    const coll = parent?.[field];
    if (coll && "items" in coll)
      return coll;
    throw new Error("Parent collection not found");
  };
  function _visit(path, item, visitor) {
    let ctrl = visitor(item, path);
    if (typeof ctrl === "symbol")
      return ctrl;
    for (const field of ["key", "value"]) {
      const token = item[field];
      if (token && "items" in token) {
        for (let i = 0;i < token.items.length; ++i) {
          const ci = _visit(Object.freeze(path.concat([[field, i]])), token.items[i], visitor);
          if (typeof ci === "number")
            i = ci - 1;
          else if (ci === BREAK)
            return BREAK;
          else if (ci === REMOVE) {
            token.items.splice(i, 1);
            i -= 1;
          }
        }
        if (typeof ctrl === "function" && field === "key")
          ctrl = ctrl(item, path);
      }
    }
    return typeof ctrl === "function" ? ctrl(item, path) : ctrl;
  }
  exports.visit = visit;
});

// node_modules/yaml/dist/parse/cst.js
var require_cst = __commonJS(function(exports) {
  var cstScalar = require_cst_scalar();
  var cstStringify = require_cst_stringify();
  var cstVisit = require_cst_visit();
  var BOM = "\uFEFF";
  var DOCUMENT = "\x02";
  var FLOW_END = "\x18";
  var SCALAR = "\x1F";
  var isCollection = (token) => !!token && ("items" in token);
  var isScalar = (token) => !!token && (token.type === "scalar" || token.type === "single-quoted-scalar" || token.type === "double-quoted-scalar" || token.type === "block-scalar");
  function prettyToken(token) {
    switch (token) {
      case BOM:
        return "<BOM>";
      case DOCUMENT:
        return "<DOC>";
      case FLOW_END:
        return "<FLOW_END>";
      case SCALAR:
        return "<SCALAR>";
      default:
        return JSON.stringify(token);
    }
  }
  function tokenType(source) {
    switch (source) {
      case BOM:
        return "byte-order-mark";
      case DOCUMENT:
        return "doc-mode";
      case FLOW_END:
        return "flow-error-end";
      case SCALAR:
        return "scalar";
      case "---":
        return "doc-start";
      case "...":
        return "doc-end";
      case "":
      case `
`:
      case `\r
`:
        return "newline";
      case "-":
        return "seq-item-ind";
      case "?":
        return "explicit-key-ind";
      case ":":
        return "map-value-ind";
      case "{":
        return "flow-map-start";
      case "}":
        return "flow-map-end";
      case "[":
        return "flow-seq-start";
      case "]":
        return "flow-seq-end";
      case ",":
        return "comma";
    }
    switch (source[0]) {
      case " ":
      case "\t":
        return "space";
      case "#":
        return "comment";
      case "%":
        return "directive-line";
      case "*":
        return "alias";
      case "&":
        return "anchor";
      case "!":
        return "tag";
      case "'":
        return "single-quoted-scalar";
      case '"':
        return "double-quoted-scalar";
      case "|":
      case ">":
        return "block-scalar-header";
    }
    return null;
  }
  exports.createScalarToken = cstScalar.createScalarToken;
  exports.resolveAsScalar = cstScalar.resolveAsScalar;
  exports.setScalarValue = cstScalar.setScalarValue;
  exports.stringify = cstStringify.stringify;
  exports.visit = cstVisit.visit;
  exports.BOM = BOM;
  exports.DOCUMENT = DOCUMENT;
  exports.FLOW_END = FLOW_END;
  exports.SCALAR = SCALAR;
  exports.isCollection = isCollection;
  exports.isScalar = isScalar;
  exports.prettyToken = prettyToken;
  exports.tokenType = tokenType;
});

// node_modules/yaml/dist/parse/lexer.js
var require_lexer = __commonJS(function(exports) {
  var cst = require_cst();
  function isEmpty(ch) {
    switch (ch) {
      case undefined:
      case " ":
      case `
`:
      case "\r":
      case "\t":
        return true;
      default:
        return false;
    }
  }
  var hexDigits = new Set("0123456789ABCDEFabcdef");
  var tagChars = new Set("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-#;/?:@&=+$_.!~*'()");
  var flowIndicatorChars = new Set(",[]{}");
  var invalidAnchorChars = new Set(` ,[]{}
\r	`);
  var isNotAnchorChar = (ch) => !ch || invalidAnchorChars.has(ch);

  class Lexer {
    constructor() {
      this.atEnd = false;
      this.blockScalarIndent = -1;
      this.blockScalarKeep = false;
      this.buffer = "";
      this.flowKey = false;
      this.flowLevel = 0;
      this.indentNext = 0;
      this.indentValue = 0;
      this.lineEndPos = null;
      this.next = null;
      this.pos = 0;
    }
    *lex(source, incomplete = false) {
      if (source) {
        if (typeof source !== "string")
          throw TypeError("source is not a string");
        this.buffer = this.buffer ? this.buffer + source : source;
        this.lineEndPos = null;
      }
      this.atEnd = !incomplete;
      let next = this.next ?? "stream";
      while (next && (incomplete || this.hasChars(1)))
        next = yield* this.parseNext(next);
    }
    atLineEnd() {
      let i = this.pos;
      let ch = this.buffer[i];
      while (ch === " " || ch === "\t")
        ch = this.buffer[++i];
      if (!ch || ch === "#" || ch === `
`)
        return true;
      if (ch === "\r")
        return this.buffer[i + 1] === `
`;
      return false;
    }
    charAt(n) {
      return this.buffer[this.pos + n];
    }
    continueScalar(offset) {
      let ch = this.buffer[offset];
      if (this.indentNext > 0) {
        let indent = 0;
        while (ch === " ")
          ch = this.buffer[++indent + offset];
        if (ch === "\r") {
          const next = this.buffer[indent + offset + 1];
          if (next === `
` || !next && !this.atEnd)
            return offset + indent + 1;
        }
        return ch === `
` || indent >= this.indentNext || !ch && !this.atEnd ? offset + indent : -1;
      }
      if (ch === "-" || ch === ".") {
        const dt = this.buffer.substr(offset, 3);
        if ((dt === "---" || dt === "...") && isEmpty(this.buffer[offset + 3]))
          return -1;
      }
      return offset;
    }
    getLine() {
      let end = this.lineEndPos;
      if (typeof end !== "number" || end !== -1 && end < this.pos) {
        end = this.buffer.indexOf(`
`, this.pos);
        this.lineEndPos = end;
      }
      if (end === -1)
        return this.atEnd ? this.buffer.substring(this.pos) : null;
      if (this.buffer[end - 1] === "\r")
        end -= 1;
      return this.buffer.substring(this.pos, end);
    }
    hasChars(n) {
      return this.pos + n <= this.buffer.length;
    }
    setNext(state) {
      this.buffer = this.buffer.substring(this.pos);
      this.pos = 0;
      this.lineEndPos = null;
      this.next = state;
      return null;
    }
    peek(n) {
      return this.buffer.substr(this.pos, n);
    }
    *parseNext(next) {
      switch (next) {
        case "stream":
          return yield* this.parseStream();
        case "line-start":
          return yield* this.parseLineStart();
        case "block-start":
          return yield* this.parseBlockStart();
        case "doc":
          return yield* this.parseDocument();
        case "flow":
          return yield* this.parseFlowCollection();
        case "quoted-scalar":
          return yield* this.parseQuotedScalar();
        case "block-scalar":
          return yield* this.parseBlockScalar();
        case "plain-scalar":
          return yield* this.parsePlainScalar();
      }
    }
    *parseStream() {
      let line = this.getLine();
      if (line === null)
        return this.setNext("stream");
      if (line[0] === cst.BOM) {
        yield* this.pushCount(1);
        line = line.substring(1);
      }
      if (line[0] === "%") {
        let dirEnd = line.length;
        let cs = line.indexOf("#");
        while (cs !== -1) {
          const ch = line[cs - 1];
          if (ch === " " || ch === "\t") {
            dirEnd = cs - 1;
            break;
          } else {
            cs = line.indexOf("#", cs + 1);
          }
        }
        while (true) {
          const ch = line[dirEnd - 1];
          if (ch === " " || ch === "\t")
            dirEnd -= 1;
          else
            break;
        }
        const n = (yield* this.pushCount(dirEnd)) + (yield* this.pushSpaces(true));
        yield* this.pushCount(line.length - n);
        this.pushNewline();
        return "stream";
      }
      if (this.atLineEnd()) {
        const sp = yield* this.pushSpaces(true);
        yield* this.pushCount(line.length - sp);
        yield* this.pushNewline();
        return "stream";
      }
      yield cst.DOCUMENT;
      return yield* this.parseLineStart();
    }
    *parseLineStart() {
      const ch = this.charAt(0);
      if (!ch && !this.atEnd)
        return this.setNext("line-start");
      if (ch === "-" || ch === ".") {
        if (!this.atEnd && !this.hasChars(4))
          return this.setNext("line-start");
        const s = this.peek(3);
        if ((s === "---" || s === "...") && isEmpty(this.charAt(3))) {
          yield* this.pushCount(3);
          this.indentValue = 0;
          this.indentNext = 0;
          return s === "---" ? "doc" : "stream";
        }
      }
      this.indentValue = yield* this.pushSpaces(false);
      if (this.indentNext > this.indentValue && !isEmpty(this.charAt(1)))
        this.indentNext = this.indentValue;
      return yield* this.parseBlockStart();
    }
    *parseBlockStart() {
      const [ch0, ch1] = this.peek(2);
      if (!ch1 && !this.atEnd)
        return this.setNext("block-start");
      if ((ch0 === "-" || ch0 === "?" || ch0 === ":") && isEmpty(ch1)) {
        const n = (yield* this.pushCount(1)) + (yield* this.pushSpaces(true));
        this.indentNext = this.indentValue + 1;
        this.indentValue += n;
        return yield* this.parseBlockStart();
      }
      return "doc";
    }
    *parseDocument() {
      yield* this.pushSpaces(true);
      const line = this.getLine();
      if (line === null)
        return this.setNext("doc");
      let n = yield* this.pushIndicators();
      switch (line[n]) {
        case "#":
          yield* this.pushCount(line.length - n);
        case undefined:
          yield* this.pushNewline();
          return yield* this.parseLineStart();
        case "{":
        case "[":
          yield* this.pushCount(1);
          this.flowKey = false;
          this.flowLevel = 1;
          return "flow";
        case "}":
        case "]":
          yield* this.pushCount(1);
          return "doc";
        case "*":
          yield* this.pushUntil(isNotAnchorChar);
          return "doc";
        case '"':
        case "'":
          return yield* this.parseQuotedScalar();
        case "|":
        case ">":
          n += yield* this.parseBlockScalarHeader();
          n += yield* this.pushSpaces(true);
          yield* this.pushCount(line.length - n);
          yield* this.pushNewline();
          return yield* this.parseBlockScalar();
        default:
          return yield* this.parsePlainScalar();
      }
    }
    *parseFlowCollection() {
      let nl, sp;
      let indent = -1;
      do {
        nl = yield* this.pushNewline();
        if (nl > 0) {
          sp = yield* this.pushSpaces(false);
          this.indentValue = indent = sp;
        } else {
          sp = 0;
        }
        sp += yield* this.pushSpaces(true);
      } while (nl + sp > 0);
      const line = this.getLine();
      if (line === null)
        return this.setNext("flow");
      if (indent !== -1 && indent < this.indentNext && line[0] !== "#" || indent === 0 && (line.startsWith("---") || line.startsWith("...")) && isEmpty(line[3])) {
        const atFlowEndMarker = indent === this.indentNext - 1 && this.flowLevel === 1 && (line[0] === "]" || line[0] === "}");
        if (!atFlowEndMarker) {
          this.flowLevel = 0;
          yield cst.FLOW_END;
          return yield* this.parseLineStart();
        }
      }
      let n = 0;
      while (line[n] === ",") {
        n += yield* this.pushCount(1);
        n += yield* this.pushSpaces(true);
        this.flowKey = false;
      }
      n += yield* this.pushIndicators();
      switch (line[n]) {
        case undefined:
          return "flow";
        case "#":
          yield* this.pushCount(line.length - n);
          return "flow";
        case "{":
        case "[":
          yield* this.pushCount(1);
          this.flowKey = false;
          this.flowLevel += 1;
          return "flow";
        case "}":
        case "]":
          yield* this.pushCount(1);
          this.flowKey = true;
          this.flowLevel -= 1;
          return this.flowLevel ? "flow" : "doc";
        case "*":
          yield* this.pushUntil(isNotAnchorChar);
          return "flow";
        case '"':
        case "'":
          this.flowKey = true;
          return yield* this.parseQuotedScalar();
        case ":": {
          const next = this.charAt(1);
          if (this.flowKey || isEmpty(next) || next === ",") {
            this.flowKey = false;
            yield* this.pushCount(1);
            yield* this.pushSpaces(true);
            return "flow";
          }
        }
        default:
          this.flowKey = false;
          return yield* this.parsePlainScalar();
      }
    }
    *parseQuotedScalar() {
      const quote = this.charAt(0);
      let end = this.buffer.indexOf(quote, this.pos + 1);
      if (quote === "'") {
        while (end !== -1 && this.buffer[end + 1] === "'")
          end = this.buffer.indexOf("'", end + 2);
      } else {
        while (end !== -1) {
          let n = 0;
          while (this.buffer[end - 1 - n] === "\\")
            n += 1;
          if (n % 2 === 0)
            break;
          end = this.buffer.indexOf('"', end + 1);
        }
      }
      const qb = this.buffer.substring(0, end);
      let nl = qb.indexOf(`
`, this.pos);
      if (nl !== -1) {
        while (nl !== -1) {
          const cs = this.continueScalar(nl + 1);
          if (cs === -1)
            break;
          nl = qb.indexOf(`
`, cs);
        }
        if (nl !== -1) {
          end = nl - (qb[nl - 1] === "\r" ? 2 : 1);
        }
      }
      if (end === -1) {
        if (!this.atEnd)
          return this.setNext("quoted-scalar");
        end = this.buffer.length;
      }
      yield* this.pushToIndex(end + 1, false);
      return this.flowLevel ? "flow" : "doc";
    }
    *parseBlockScalarHeader() {
      this.blockScalarIndent = -1;
      this.blockScalarKeep = false;
      let i = this.pos;
      while (true) {
        const ch = this.buffer[++i];
        if (ch === "+")
          this.blockScalarKeep = true;
        else if (ch > "0" && ch <= "9")
          this.blockScalarIndent = Number(ch) - 1;
        else if (ch !== "-")
          break;
      }
      return yield* this.pushUntil((ch) => isEmpty(ch) || ch === "#");
    }
    *parseBlockScalar() {
      let nl = this.pos - 1;
      let indent = 0;
      let ch;
      loop:
        for (let i = this.pos;ch = this.buffer[i]; ++i) {
          switch (ch) {
            case " ":
              indent += 1;
              break;
            case `
`:
              nl = i;
              indent = 0;
              break;
            case "\r": {
              const next = this.buffer[i + 1];
              if (!next && !this.atEnd)
                return this.setNext("block-scalar");
              if (next === `
`)
                break;
            }
            default:
              break loop;
          }
        }
      if (!ch && !this.atEnd)
        return this.setNext("block-scalar");
      if (indent >= this.indentNext) {
        if (this.blockScalarIndent === -1)
          this.indentNext = indent;
        else {
          this.indentNext = this.blockScalarIndent + (this.indentNext === 0 ? 1 : this.indentNext);
        }
        do {
          const cs = this.continueScalar(nl + 1);
          if (cs === -1)
            break;
          nl = this.buffer.indexOf(`
`, cs);
        } while (nl !== -1);
        if (nl === -1) {
          if (!this.atEnd)
            return this.setNext("block-scalar");
          nl = this.buffer.length;
        }
      }
      let i = nl + 1;
      ch = this.buffer[i];
      while (ch === " ")
        ch = this.buffer[++i];
      if (ch === "\t") {
        while (ch === "\t" || ch === " " || ch === "\r" || ch === `
`)
          ch = this.buffer[++i];
        nl = i - 1;
      } else if (!this.blockScalarKeep) {
        do {
          let i = nl - 1;
          let ch = this.buffer[i];
          if (ch === "\r")
            ch = this.buffer[--i];
          const lastChar = i;
          while (ch === " ")
            ch = this.buffer[--i];
          if (ch === `
` && i >= this.pos && i + 1 + indent > lastChar)
            nl = i;
          else
            break;
        } while (true);
      }
      yield cst.SCALAR;
      yield* this.pushToIndex(nl + 1, true);
      return yield* this.parseLineStart();
    }
    *parsePlainScalar() {
      const inFlow = this.flowLevel > 0;
      let end = this.pos - 1;
      let i = this.pos - 1;
      let ch;
      while (ch = this.buffer[++i]) {
        if (ch === ":") {
          const next = this.buffer[i + 1];
          if (isEmpty(next) || inFlow && flowIndicatorChars.has(next))
            break;
          end = i;
        } else if (isEmpty(ch)) {
          let next = this.buffer[i + 1];
          if (ch === "\r") {
            if (next === `
`) {
              i += 1;
              ch = `
`;
              next = this.buffer[i + 1];
            } else
              end = i;
          }
          if (next === "#" || inFlow && flowIndicatorChars.has(next))
            break;
          if (ch === `
`) {
            const cs = this.continueScalar(i + 1);
            if (cs === -1)
              break;
            i = Math.max(i, cs - 2);
          }
        } else {
          if (inFlow && flowIndicatorChars.has(ch))
            break;
          end = i;
        }
      }
      if (!ch && !this.atEnd)
        return this.setNext("plain-scalar");
      yield cst.SCALAR;
      yield* this.pushToIndex(end + 1, true);
      return inFlow ? "flow" : "doc";
    }
    *pushCount(n) {
      if (n > 0) {
        yield this.buffer.substr(this.pos, n);
        this.pos += n;
        return n;
      }
      return 0;
    }
    *pushToIndex(i, allowEmpty) {
      const s = this.buffer.slice(this.pos, i);
      if (s) {
        yield s;
        this.pos += s.length;
        return s.length;
      } else if (allowEmpty)
        yield "";
      return 0;
    }
    *pushIndicators() {
      switch (this.charAt(0)) {
        case "!":
          return (yield* this.pushTag()) + (yield* this.pushSpaces(true)) + (yield* this.pushIndicators());
        case "&":
          return (yield* this.pushUntil(isNotAnchorChar)) + (yield* this.pushSpaces(true)) + (yield* this.pushIndicators());
        case "-":
        case "?":
        case ":": {
          const inFlow = this.flowLevel > 0;
          const ch1 = this.charAt(1);
          if (isEmpty(ch1) || inFlow && flowIndicatorChars.has(ch1)) {
            if (!inFlow)
              this.indentNext = this.indentValue + 1;
            else if (this.flowKey)
              this.flowKey = false;
            return (yield* this.pushCount(1)) + (yield* this.pushSpaces(true)) + (yield* this.pushIndicators());
          }
        }
      }
      return 0;
    }
    *pushTag() {
      if (this.charAt(1) === "<") {
        let i = this.pos + 2;
        let ch = this.buffer[i];
        while (!isEmpty(ch) && ch !== ">")
          ch = this.buffer[++i];
        return yield* this.pushToIndex(ch === ">" ? i + 1 : i, false);
      } else {
        let i = this.pos + 1;
        let ch = this.buffer[i];
        while (ch) {
          if (tagChars.has(ch))
            ch = this.buffer[++i];
          else if (ch === "%" && hexDigits.has(this.buffer[i + 1]) && hexDigits.has(this.buffer[i + 2])) {
            ch = this.buffer[i += 3];
          } else
            break;
        }
        return yield* this.pushToIndex(i, false);
      }
    }
    *pushNewline() {
      const ch = this.buffer[this.pos];
      if (ch === `
`)
        return yield* this.pushCount(1);
      else if (ch === "\r" && this.charAt(1) === `
`)
        return yield* this.pushCount(2);
      else
        return 0;
    }
    *pushSpaces(allowTabs) {
      let i = this.pos - 1;
      let ch;
      do {
        ch = this.buffer[++i];
      } while (ch === " " || allowTabs && ch === "\t");
      const n = i - this.pos;
      if (n > 0) {
        yield this.buffer.substr(this.pos, n);
        this.pos = i;
      }
      return n;
    }
    *pushUntil(test) {
      let i = this.pos;
      let ch = this.buffer[i];
      while (!test(ch))
        ch = this.buffer[++i];
      return yield* this.pushToIndex(i, false);
    }
  }
  exports.Lexer = Lexer;
});

// node_modules/yaml/dist/parse/line-counter.js
var require_line_counter = __commonJS(function(exports) {
  class LineCounter {
    constructor() {
      this.lineStarts = [];
      this.addNewLine = (offset) => this.lineStarts.push(offset);
      this.linePos = (offset) => {
        let low = 0;
        let high = this.lineStarts.length;
        while (low < high) {
          const mid = low + high >> 1;
          if (this.lineStarts[mid] < offset)
            low = mid + 1;
          else
            high = mid;
        }
        if (this.lineStarts[low] === offset)
          return { line: low + 1, col: 1 };
        if (low === 0)
          return { line: 0, col: offset };
        const start = this.lineStarts[low - 1];
        return { line: low, col: offset - start + 1 };
      };
    }
  }
  exports.LineCounter = LineCounter;
});

// node_modules/yaml/dist/parse/parser.js
var require_parser = __commonJS(function(exports) {
  var node_process = __require("process");
  var cst = require_cst();
  var lexer = require_lexer();
  function includesToken(list, type) {
    for (let i = 0;i < list.length; ++i)
      if (list[i].type === type)
        return true;
    return false;
  }
  function findNonEmptyIndex(list) {
    for (let i = 0;i < list.length; ++i) {
      switch (list[i].type) {
        case "space":
        case "comment":
        case "newline":
          break;
        default:
          return i;
      }
    }
    return -1;
  }
  function isFlowToken(token) {
    switch (token?.type) {
      case "alias":
      case "scalar":
      case "single-quoted-scalar":
      case "double-quoted-scalar":
      case "flow-collection":
        return true;
      default:
        return false;
    }
  }
  function getPrevProps(parent) {
    switch (parent.type) {
      case "document":
        return parent.start;
      case "block-map": {
        const it = parent.items[parent.items.length - 1];
        return it.sep ?? it.start;
      }
      case "block-seq":
        return parent.items[parent.items.length - 1].start;
      default:
        return [];
    }
  }
  function getFirstKeyStartProps(prev) {
    if (prev.length === 0)
      return [];
    let i = prev.length;
    loop:
      while (--i >= 0) {
        switch (prev[i].type) {
          case "doc-start":
          case "explicit-key-ind":
          case "map-value-ind":
          case "seq-item-ind":
          case "newline":
            break loop;
        }
      }
    while (prev[++i]?.type === "space") {}
    return prev.splice(i, prev.length);
  }
  function fixFlowSeqItems(fc) {
    if (fc.start.type === "flow-seq-start") {
      for (const it of fc.items) {
        if (it.sep && !it.value && !includesToken(it.start, "explicit-key-ind") && !includesToken(it.sep, "map-value-ind")) {
          if (it.key)
            it.value = it.key;
          delete it.key;
          if (isFlowToken(it.value)) {
            if (it.value.end)
              Array.prototype.push.apply(it.value.end, it.sep);
            else
              it.value.end = it.sep;
          } else
            Array.prototype.push.apply(it.start, it.sep);
          delete it.sep;
        }
      }
    }
  }

  class Parser {
    constructor(onNewLine) {
      this.atNewLine = true;
      this.atScalar = false;
      this.indent = 0;
      this.offset = 0;
      this.onKeyLine = false;
      this.stack = [];
      this.source = "";
      this.type = "";
      this.lexer = new lexer.Lexer;
      this.onNewLine = onNewLine;
    }
    *parse(source, incomplete = false) {
      if (this.onNewLine && this.offset === 0)
        this.onNewLine(0);
      for (const lexeme of this.lexer.lex(source, incomplete))
        yield* this.next(lexeme);
      if (!incomplete)
        yield* this.end();
    }
    *next(source) {
      this.source = source;
      if (node_process.env.LOG_TOKENS)
        console.log("|", cst.prettyToken(source));
      if (this.atScalar) {
        this.atScalar = false;
        yield* this.step();
        this.offset += source.length;
        return;
      }
      const type = cst.tokenType(source);
      if (!type) {
        const message = `Not a YAML token: ${source}`;
        yield* this.pop({ type: "error", offset: this.offset, message, source });
        this.offset += source.length;
      } else if (type === "scalar") {
        this.atNewLine = false;
        this.atScalar = true;
        this.type = "scalar";
      } else {
        this.type = type;
        yield* this.step();
        switch (type) {
          case "newline":
            this.atNewLine = true;
            this.indent = 0;
            if (this.onNewLine)
              this.onNewLine(this.offset + source.length);
            break;
          case "space":
            if (this.atNewLine && source[0] === " ")
              this.indent += source.length;
            break;
          case "explicit-key-ind":
          case "map-value-ind":
          case "seq-item-ind":
            if (this.atNewLine)
              this.indent += source.length;
            break;
          case "doc-mode":
          case "flow-error-end":
            return;
          default:
            this.atNewLine = false;
        }
        this.offset += source.length;
      }
    }
    *end() {
      while (this.stack.length > 0)
        yield* this.pop();
    }
    get sourceToken() {
      const st = {
        type: this.type,
        offset: this.offset,
        indent: this.indent,
        source: this.source
      };
      return st;
    }
    *step() {
      const top = this.peek(1);
      if (this.type === "doc-end" && (!top || top.type !== "doc-end")) {
        while (this.stack.length > 0)
          yield* this.pop();
        this.stack.push({
          type: "doc-end",
          offset: this.offset,
          source: this.source
        });
        return;
      }
      if (!top)
        return yield* this.stream();
      switch (top.type) {
        case "document":
          return yield* this.document(top);
        case "alias":
        case "scalar":
        case "single-quoted-scalar":
        case "double-quoted-scalar":
          return yield* this.scalar(top);
        case "block-scalar":
          return yield* this.blockScalar(top);
        case "block-map":
          return yield* this.blockMap(top);
        case "block-seq":
          return yield* this.blockSequence(top);
        case "flow-collection":
          return yield* this.flowCollection(top);
        case "doc-end":
          return yield* this.documentEnd(top);
      }
      yield* this.pop();
    }
    peek(n) {
      return this.stack[this.stack.length - n];
    }
    *pop(error) {
      const token = error ?? this.stack.pop();
      if (!token) {
        const message = "Tried to pop an empty stack";
        yield { type: "error", offset: this.offset, source: "", message };
      } else if (this.stack.length === 0) {
        yield token;
      } else {
        const top = this.peek(1);
        if (token.type === "block-scalar") {
          token.indent = "indent" in top ? top.indent : 0;
        } else if (token.type === "flow-collection" && top.type === "document") {
          token.indent = 0;
        }
        if (token.type === "flow-collection")
          fixFlowSeqItems(token);
        switch (top.type) {
          case "document":
            top.value = token;
            break;
          case "block-scalar":
            top.props.push(token);
            break;
          case "block-map": {
            const it = top.items[top.items.length - 1];
            if (it.value) {
              top.items.push({ start: [], key: token, sep: [] });
              this.onKeyLine = true;
              return;
            } else if (it.sep) {
              it.value = token;
            } else {
              Object.assign(it, { key: token, sep: [] });
              this.onKeyLine = !it.explicitKey;
              return;
            }
            break;
          }
          case "block-seq": {
            const it = top.items[top.items.length - 1];
            if (it.value)
              top.items.push({ start: [], value: token });
            else
              it.value = token;
            break;
          }
          case "flow-collection": {
            const it = top.items[top.items.length - 1];
            if (!it || it.value)
              top.items.push({ start: [], key: token, sep: [] });
            else if (it.sep)
              it.value = token;
            else
              Object.assign(it, { key: token, sep: [] });
            return;
          }
          default:
            yield* this.pop();
            yield* this.pop(token);
        }
        if ((top.type === "document" || top.type === "block-map" || top.type === "block-seq") && (token.type === "block-map" || token.type === "block-seq")) {
          const last = token.items[token.items.length - 1];
          if (last && !last.sep && !last.value && last.start.length > 0 && findNonEmptyIndex(last.start) === -1 && (token.indent === 0 || last.start.every((st) => st.type !== "comment" || st.indent < token.indent))) {
            if (top.type === "document")
              top.end = last.start;
            else
              top.items.push({ start: last.start });
            token.items.splice(-1, 1);
          }
        }
      }
    }
    *stream() {
      switch (this.type) {
        case "directive-line":
          yield { type: "directive", offset: this.offset, source: this.source };
          return;
        case "byte-order-mark":
        case "space":
        case "comment":
        case "newline":
          yield this.sourceToken;
          return;
        case "doc-mode":
        case "doc-start": {
          const doc = {
            type: "document",
            offset: this.offset,
            start: []
          };
          if (this.type === "doc-start")
            doc.start.push(this.sourceToken);
          this.stack.push(doc);
          return;
        }
      }
      yield {
        type: "error",
        offset: this.offset,
        message: `Unexpected ${this.type} token in YAML stream`,
        source: this.source
      };
    }
    *document(doc) {
      if (doc.value)
        return yield* this.lineEnd(doc);
      switch (this.type) {
        case "doc-start": {
          if (findNonEmptyIndex(doc.start) !== -1) {
            yield* this.pop();
            yield* this.step();
          } else
            doc.start.push(this.sourceToken);
          return;
        }
        case "anchor":
        case "tag":
        case "space":
        case "comment":
        case "newline":
          doc.start.push(this.sourceToken);
          return;
      }
      const bv = this.startBlockValue(doc);
      if (bv)
        this.stack.push(bv);
      else {
        yield {
          type: "error",
          offset: this.offset,
          message: `Unexpected ${this.type} token in YAML document`,
          source: this.source
        };
      }
    }
    *scalar(scalar) {
      if (this.type === "map-value-ind") {
        const prev = getPrevProps(this.peek(2));
        const start = getFirstKeyStartProps(prev);
        let sep;
        if (scalar.end) {
          sep = scalar.end;
          sep.push(this.sourceToken);
          delete scalar.end;
        } else
          sep = [this.sourceToken];
        const map = {
          type: "block-map",
          offset: scalar.offset,
          indent: scalar.indent,
          items: [{ start, key: scalar, sep }]
        };
        this.onKeyLine = true;
        this.stack[this.stack.length - 1] = map;
      } else
        yield* this.lineEnd(scalar);
    }
    *blockScalar(scalar) {
      switch (this.type) {
        case "space":
        case "comment":
        case "newline":
          scalar.props.push(this.sourceToken);
          return;
        case "scalar":
          scalar.source = this.source;
          this.atNewLine = true;
          this.indent = 0;
          if (this.onNewLine) {
            let nl = this.source.indexOf(`
`) + 1;
            while (nl !== 0) {
              this.onNewLine(this.offset + nl);
              nl = this.source.indexOf(`
`, nl) + 1;
            }
          }
          yield* this.pop();
          break;
        default:
          yield* this.pop();
          yield* this.step();
      }
    }
    *blockMap(map) {
      const it = map.items[map.items.length - 1];
      switch (this.type) {
        case "newline":
          this.onKeyLine = false;
          if (it.value) {
            const end = "end" in it.value ? it.value.end : undefined;
            const last = Array.isArray(end) ? end[end.length - 1] : undefined;
            if (last?.type === "comment")
              end?.push(this.sourceToken);
            else
              map.items.push({ start: [this.sourceToken] });
          } else if (it.sep) {
            it.sep.push(this.sourceToken);
          } else {
            it.start.push(this.sourceToken);
          }
          return;
        case "space":
        case "comment":
          if (it.value) {
            map.items.push({ start: [this.sourceToken] });
          } else if (it.sep) {
            it.sep.push(this.sourceToken);
          } else {
            if (this.atIndentedComment(it.start, map.indent)) {
              const prev = map.items[map.items.length - 2];
              const end = prev?.value?.end;
              if (Array.isArray(end)) {
                Array.prototype.push.apply(end, it.start);
                end.push(this.sourceToken);
                map.items.pop();
                return;
              }
            }
            it.start.push(this.sourceToken);
          }
          return;
      }
      if (this.indent >= map.indent) {
        const atMapIndent = !this.onKeyLine && this.indent === map.indent;
        const atNextItem = atMapIndent && (it.sep || it.explicitKey) && this.type !== "seq-item-ind";
        let start = [];
        if (atNextItem && it.sep && !it.value) {
          const nl = [];
          for (let i = 0;i < it.sep.length; ++i) {
            const st = it.sep[i];
            switch (st.type) {
              case "newline":
                nl.push(i);
                break;
              case "space":
                break;
              case "comment":
                if (st.indent > map.indent)
                  nl.length = 0;
                break;
              default:
                nl.length = 0;
            }
          }
          if (nl.length >= 2)
            start = it.sep.splice(nl[1]);
        }
        switch (this.type) {
          case "anchor":
          case "tag":
            if (atNextItem || it.value) {
              start.push(this.sourceToken);
              map.items.push({ start });
              this.onKeyLine = true;
            } else if (it.sep) {
              it.sep.push(this.sourceToken);
            } else {
              it.start.push(this.sourceToken);
            }
            return;
          case "explicit-key-ind":
            if (!it.sep && !it.explicitKey) {
              it.start.push(this.sourceToken);
              it.explicitKey = true;
            } else if (atNextItem || it.value) {
              start.push(this.sourceToken);
              map.items.push({ start, explicitKey: true });
            } else {
              this.stack.push({
                type: "block-map",
                offset: this.offset,
                indent: this.indent,
                items: [{ start: [this.sourceToken], explicitKey: true }]
              });
            }
            this.onKeyLine = true;
            return;
          case "map-value-ind":
            if (it.explicitKey) {
              if (!it.sep) {
                if (includesToken(it.start, "newline")) {
                  Object.assign(it, { key: null, sep: [this.sourceToken] });
                } else {
                  const start = getFirstKeyStartProps(it.start);
                  this.stack.push({
                    type: "block-map",
                    offset: this.offset,
                    indent: this.indent,
                    items: [{ start, key: null, sep: [this.sourceToken] }]
                  });
                }
              } else if (it.value) {
                map.items.push({ start: [], key: null, sep: [this.sourceToken] });
              } else if (includesToken(it.sep, "map-value-ind")) {
                this.stack.push({
                  type: "block-map",
                  offset: this.offset,
                  indent: this.indent,
                  items: [{ start, key: null, sep: [this.sourceToken] }]
                });
              } else if (isFlowToken(it.key) && !includesToken(it.sep, "newline")) {
                const start = getFirstKeyStartProps(it.start);
                const key = it.key;
                const sep = it.sep;
                sep.push(this.sourceToken);
                delete it.key;
                delete it.sep;
                this.stack.push({
                  type: "block-map",
                  offset: this.offset,
                  indent: this.indent,
                  items: [{ start, key, sep }]
                });
              } else if (start.length > 0) {
                it.sep = it.sep.concat(start, this.sourceToken);
              } else {
                it.sep.push(this.sourceToken);
              }
            } else {
              if (!it.sep) {
                Object.assign(it, { key: null, sep: [this.sourceToken] });
              } else if (it.value || atNextItem) {
                map.items.push({ start, key: null, sep: [this.sourceToken] });
              } else if (includesToken(it.sep, "map-value-ind")) {
                this.stack.push({
                  type: "block-map",
                  offset: this.offset,
                  indent: this.indent,
                  items: [{ start: [], key: null, sep: [this.sourceToken] }]
                });
              } else {
                it.sep.push(this.sourceToken);
              }
            }
            this.onKeyLine = true;
            return;
          case "alias":
          case "scalar":
          case "single-quoted-scalar":
          case "double-quoted-scalar": {
            const fs = this.flowScalar(this.type);
            if (atNextItem || it.value) {
              map.items.push({ start, key: fs, sep: [] });
              this.onKeyLine = true;
            } else if (it.sep) {
              this.stack.push(fs);
            } else {
              Object.assign(it, { key: fs, sep: [] });
              this.onKeyLine = true;
            }
            return;
          }
          default: {
            const bv = this.startBlockValue(map);
            if (bv) {
              if (bv.type === "block-seq") {
                if (!it.explicitKey && it.sep && !includesToken(it.sep, "newline")) {
                  yield* this.pop({
                    type: "error",
                    offset: this.offset,
                    message: "Unexpected block-seq-ind on same line with key",
                    source: this.source
                  });
                  return;
                }
              } else if (atMapIndent) {
                map.items.push({ start });
              }
              this.stack.push(bv);
              return;
            }
          }
        }
      }
      yield* this.pop();
      yield* this.step();
    }
    *blockSequence(seq) {
      const it = seq.items[seq.items.length - 1];
      switch (this.type) {
        case "newline":
          if (it.value) {
            const end = "end" in it.value ? it.value.end : undefined;
            const last = Array.isArray(end) ? end[end.length - 1] : undefined;
            if (last?.type === "comment")
              end?.push(this.sourceToken);
            else
              seq.items.push({ start: [this.sourceToken] });
          } else
            it.start.push(this.sourceToken);
          return;
        case "space":
        case "comment":
          if (it.value)
            seq.items.push({ start: [this.sourceToken] });
          else {
            if (this.atIndentedComment(it.start, seq.indent)) {
              const prev = seq.items[seq.items.length - 2];
              const end = prev?.value?.end;
              if (Array.isArray(end)) {
                Array.prototype.push.apply(end, it.start);
                end.push(this.sourceToken);
                seq.items.pop();
                return;
              }
            }
            it.start.push(this.sourceToken);
          }
          return;
        case "anchor":
        case "tag":
          if (it.value || this.indent <= seq.indent)
            break;
          it.start.push(this.sourceToken);
          return;
        case "seq-item-ind":
          if (this.indent !== seq.indent)
            break;
          if (it.value || includesToken(it.start, "seq-item-ind"))
            seq.items.push({ start: [this.sourceToken] });
          else
            it.start.push(this.sourceToken);
          return;
      }
      if (this.indent > seq.indent) {
        const bv = this.startBlockValue(seq);
        if (bv) {
          this.stack.push(bv);
          return;
        }
      }
      yield* this.pop();
      yield* this.step();
    }
    *flowCollection(fc) {
      const it = fc.items[fc.items.length - 1];
      if (this.type === "flow-error-end") {
        let top;
        do {
          yield* this.pop();
          top = this.peek(1);
        } while (top && top.type === "flow-collection");
      } else if (fc.end.length === 0) {
        switch (this.type) {
          case "comma":
          case "explicit-key-ind":
            if (!it || it.sep)
              fc.items.push({ start: [this.sourceToken] });
            else
              it.start.push(this.sourceToken);
            return;
          case "map-value-ind":
            if (!it || it.value)
              fc.items.push({ start: [], key: null, sep: [this.sourceToken] });
            else if (it.sep)
              it.sep.push(this.sourceToken);
            else
              Object.assign(it, { key: null, sep: [this.sourceToken] });
            return;
          case "space":
          case "comment":
          case "newline":
          case "anchor":
          case "tag":
            if (!it || it.value)
              fc.items.push({ start: [this.sourceToken] });
            else if (it.sep)
              it.sep.push(this.sourceToken);
            else
              it.start.push(this.sourceToken);
            return;
          case "alias":
          case "scalar":
          case "single-quoted-scalar":
          case "double-quoted-scalar": {
            const fs = this.flowScalar(this.type);
            if (!it || it.value)
              fc.items.push({ start: [], key: fs, sep: [] });
            else if (it.sep)
              this.stack.push(fs);
            else
              Object.assign(it, { key: fs, sep: [] });
            return;
          }
          case "flow-map-end":
          case "flow-seq-end":
            fc.end.push(this.sourceToken);
            return;
        }
        const bv = this.startBlockValue(fc);
        if (bv)
          this.stack.push(bv);
        else {
          yield* this.pop();
          yield* this.step();
        }
      } else {
        const parent = this.peek(2);
        if (parent.type === "block-map" && (this.type === "map-value-ind" && parent.indent === fc.indent || this.type === "newline" && !parent.items[parent.items.length - 1].sep)) {
          yield* this.pop();
          yield* this.step();
        } else if (this.type === "map-value-ind" && parent.type !== "flow-collection") {
          const prev = getPrevProps(parent);
          const start = getFirstKeyStartProps(prev);
          fixFlowSeqItems(fc);
          const sep = fc.end.splice(1, fc.end.length);
          sep.push(this.sourceToken);
          const map = {
            type: "block-map",
            offset: fc.offset,
            indent: fc.indent,
            items: [{ start, key: fc, sep }]
          };
          this.onKeyLine = true;
          this.stack[this.stack.length - 1] = map;
        } else {
          yield* this.lineEnd(fc);
        }
      }
    }
    flowScalar(type) {
      if (this.onNewLine) {
        let nl = this.source.indexOf(`
`) + 1;
        while (nl !== 0) {
          this.onNewLine(this.offset + nl);
          nl = this.source.indexOf(`
`, nl) + 1;
        }
      }
      return {
        type,
        offset: this.offset,
        indent: this.indent,
        source: this.source
      };
    }
    startBlockValue(parent) {
      switch (this.type) {
        case "alias":
        case "scalar":
        case "single-quoted-scalar":
        case "double-quoted-scalar":
          return this.flowScalar(this.type);
        case "block-scalar-header":
          return {
            type: "block-scalar",
            offset: this.offset,
            indent: this.indent,
            props: [this.sourceToken],
            source: ""
          };
        case "flow-map-start":
        case "flow-seq-start":
          return {
            type: "flow-collection",
            offset: this.offset,
            indent: this.indent,
            start: this.sourceToken,
            items: [],
            end: []
          };
        case "seq-item-ind":
          return {
            type: "block-seq",
            offset: this.offset,
            indent: this.indent,
            items: [{ start: [this.sourceToken] }]
          };
        case "explicit-key-ind": {
          this.onKeyLine = true;
          const prev = getPrevProps(parent);
          const start = getFirstKeyStartProps(prev);
          start.push(this.sourceToken);
          return {
            type: "block-map",
            offset: this.offset,
            indent: this.indent,
            items: [{ start, explicitKey: true }]
          };
        }
        case "map-value-ind": {
          this.onKeyLine = true;
          const prev = getPrevProps(parent);
          const start = getFirstKeyStartProps(prev);
          return {
            type: "block-map",
            offset: this.offset,
            indent: this.indent,
            items: [{ start, key: null, sep: [this.sourceToken] }]
          };
        }
      }
      return null;
    }
    atIndentedComment(start, indent) {
      if (this.type !== "comment")
        return false;
      if (this.indent <= indent)
        return false;
      return start.every((st) => st.type === "newline" || st.type === "space");
    }
    *documentEnd(docEnd) {
      if (this.type !== "doc-mode") {
        if (docEnd.end)
          docEnd.end.push(this.sourceToken);
        else
          docEnd.end = [this.sourceToken];
        if (this.type === "newline")
          yield* this.pop();
      }
    }
    *lineEnd(token) {
      switch (this.type) {
        case "comma":
        case "doc-start":
        case "doc-end":
        case "flow-seq-end":
        case "flow-map-end":
        case "map-value-ind":
          yield* this.pop();
          yield* this.step();
          break;
        case "newline":
          this.onKeyLine = false;
        case "space":
        case "comment":
        default:
          if (token.end)
            token.end.push(this.sourceToken);
          else
            token.end = [this.sourceToken];
          if (this.type === "newline")
            yield* this.pop();
      }
    }
  }
  exports.Parser = Parser;
});

// node_modules/yaml/dist/public-api.js
var require_public_api = __commonJS(function(exports) {
  var composer = require_composer();
  var Document = require_Document();
  var errors = require_errors();
  var log = require_log();
  var identity = require_identity();
  var lineCounter = require_line_counter();
  var parser = require_parser();
  function parseOptions(options) {
    const prettyErrors = options.prettyErrors !== false;
    const lineCounter$1 = options.lineCounter || prettyErrors && new lineCounter.LineCounter || null;
    return { lineCounter: lineCounter$1, prettyErrors };
  }
  function parseAllDocuments(source, options = {}) {
    const { lineCounter, prettyErrors } = parseOptions(options);
    const parser$1 = new parser.Parser(lineCounter?.addNewLine);
    const composer$1 = new composer.Composer(options);
    const docs = Array.from(composer$1.compose(parser$1.parse(source)));
    if (prettyErrors && lineCounter)
      for (const doc of docs) {
        doc.errors.forEach(errors.prettifyError(source, lineCounter));
        doc.warnings.forEach(errors.prettifyError(source, lineCounter));
      }
    if (docs.length > 0)
      return docs;
    return Object.assign([], { empty: true }, composer$1.streamInfo());
  }
  function parseDocument(source, options = {}) {
    const { lineCounter, prettyErrors } = parseOptions(options);
    const parser$1 = new parser.Parser(lineCounter?.addNewLine);
    const composer$1 = new composer.Composer(options);
    let doc = null;
    for (const _doc of composer$1.compose(parser$1.parse(source), true, source.length)) {
      if (!doc)
        doc = _doc;
      else if (doc.options.logLevel !== "silent") {
        doc.errors.push(new errors.YAMLParseError(_doc.range.slice(0, 2), "MULTIPLE_DOCS", "Source contains multiple documents; please use YAML.parseAllDocuments()"));
        break;
      }
    }
    if (prettyErrors && lineCounter) {
      doc.errors.forEach(errors.prettifyError(source, lineCounter));
      doc.warnings.forEach(errors.prettifyError(source, lineCounter));
    }
    return doc;
  }
  function parse(src, reviver, options) {
    let _reviver = undefined;
    if (typeof reviver === "function") {
      _reviver = reviver;
    } else if (options === undefined && reviver && typeof reviver === "object") {
      options = reviver;
    }
    const doc = parseDocument(src, options);
    if (!doc)
      return null;
    doc.warnings.forEach((warning) => log.warn(doc.options.logLevel, warning));
    if (doc.errors.length > 0) {
      if (doc.options.logLevel !== "silent")
        throw doc.errors[0];
      else
        doc.errors = [];
    }
    return doc.toJS(Object.assign({ reviver: _reviver }, options));
  }
  function stringify(value, replacer, options) {
    let _replacer = null;
    if (typeof replacer === "function" || Array.isArray(replacer)) {
      _replacer = replacer;
    } else if (options === undefined && replacer) {
      options = replacer;
    }
    if (typeof options === "string")
      options = options.length;
    if (typeof options === "number") {
      const indent = Math.round(options);
      options = indent < 1 ? undefined : indent > 8 ? { indent: 8 } : { indent };
    }
    if (value === undefined) {
      const { keepUndefined } = options ?? replacer ?? {};
      if (!keepUndefined)
        return;
    }
    if (identity.isDocument(value) && !_replacer)
      return value.toString(options);
    return new Document.Document(value, _replacer, options).toString(options);
  }
  exports.parse = parse;
  exports.parseAllDocuments = parseAllDocuments;
  exports.parseDocument = parseDocument;
  exports.stringify = stringify;
});

// cli/ocg.ts
import { readFileSync as readFileSync13, writeFileSync as writeFileSync3, writeSync as writeSync3 } from "node:fs";
// package.json
var package_default = {
  name: "@cleocode/goal",
  version: "0.13.2",
  description: "CLEO Goal: persistent, host-verified goal mode for OpenCode 2 (and any harness through cleo-goal tick), with a structured goal contract and a live TUI.",
  type: "module",
  license: "MIT",
  publishConfig: {
    access: "public",
    provenance: true
  },
  engines: {
    node: ">=22.14.0",
    opencode: ">=2.0.22"
  },
  scripts: {
    "build:tui": "bun scripts/build-tui.mjs",
    "check:tui": "bun scripts/build-tui.mjs --check",
    "build:cli": "bun scripts/build-cli.mjs",
    "check:cli": "bun scripts/build-cli.mjs --check",
    prepublishOnly: "bun run check:tui && bun run check:cli",
    test: "bun test --timeout 120000",
    "test:host": "bun test test/host --timeout 120000",
    typecheck: "bun run check:tui && bun run check:cli && tsc --noEmit",
    "build:all": "bun run build:tui && bun run build:cli",
    lint: "biome lint ."
  },
  devDependencies: {
    "@biomejs/biome": "^2.6.4",
    "@cleocode/core": "2026.12.18",
    "@opencode/client": "2.0.22",
    "@opencode/plugin": "2.0.22",
    "@opencode/theme": "2.0.22",
    "@opentui/core": "0.5.14",
    "@types/bun": "^1.3.0",
    typescript: "^5.9.3"
  },
  bin: {
    "cleo-goal": "./dist/cli.js",
    ocg: "./dist/cli.js"
  },
  exports: {
    ".": "./server.ts",
    "./server": "./server.ts",
    "./tui": "./dist/tui.js",
    "./rpc": "./rpc.ts"
  },
  files: [
    "server.ts",
    "tui.tsx",
    "rpc.ts",
    "cli",
    "dist",
    "src",
    "skills",
    "!skills/*/evals",
    "README.md",
    "LICENSE",
    "CHANGELOG.md"
  ],
  repository: {
    type: "git",
    url: "git+https://github.com/kryptobaseddev/open-goal.git"
  },
  homepage: "https://github.com/kryptobaseddev/open-goal#readme",
  keywords: [
    "opencode",
    "opencode-plugin",
    "goal",
    "goal-mode",
    "autonomous",
    "agent",
    "cleo",
    "cleo-goal",
    "harness"
  ],
  peerDependencies: {
    "@cleocode/core": ">=2026.12.18"
  },
  peerDependenciesMeta: {
    "@cleocode/core": {
      optional: true
    }
  },
  dependencies: {
    "@opentui/solid": "0.5.14",
    "solid-js": "1.9.15",
    yaml: "2.8.1"
  },
  bugs: {
    url: "https://github.com/kryptobaseddev/open-goal/issues"
  },
  overrides: {
    "@aws-sdk/client-cognito-identity": "3.1057.0",
    "@aws-sdk/core": "3.978.1",
    "@aws-sdk/credential-provider-cognito-identity": "3.972.71",
    "@aws-sdk/credential-provider-env": "3.972.72",
    "@aws-sdk/credential-provider-http": "3.972.74",
    "@aws-sdk/credential-provider-ini": "3.973.17",
    "@aws-sdk/credential-provider-login": "3.972.79",
    "@aws-sdk/credential-provider-node": "3.972.84",
    "@aws-sdk/credential-provider-process": "3.972.72",
    "@aws-sdk/credential-provider-sso": "3.973.16",
    "@aws-sdk/credential-provider-web-identity": "3.972.78",
    "@aws-sdk/credential-providers": "3.1057.0",
    "@aws-sdk/nested-clients": "3.997.46",
    "@aws-sdk/signature-v4-multi-region": "3.996.47",
    "@aws-sdk/token-providers": "3.1138.0",
    "@aws-sdk/types": "3.974.6",
    "@aws-sdk/util-locate-window": "3.965.10",
    "@aws-sdk/xml-builder": "3.972.41"
  }
};

// src/cli/install.ts
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
var INSTALL_SCHEMA_VERSION = 1;
var PACKAGE_NAME = "@cleocode/goal";
var IDENTITIES = [PACKAGE_NAME, "github:kryptobaseddev/open-goal", "github:kryptobaseddev/opencode-goal", "open-goal", "opencode-goal"];
var PROJECT_CONFIG = join(".opencode", "opencode.json");

class InstallError extends Error {
}
var specOf = (entry) => typeof entry === "string" ? entry : Array.isArray(entry) ? entry[0] : entry.package;
function identity(spec) {
  const hash = spec.indexOf("#");
  const bare = hash === -1 ? spec : spec.slice(0, hash);
  const at = bare.lastIndexOf("@");
  return at > 0 ? bare.slice(0, at) : bare;
}
var isOurs = (entry) => IDENTITIES.includes(identity(specOf(entry)));
var withSpec = (entry, spec) => typeof entry === "string" ? spec : Array.isArray(entry) ? [spec, entry[1]] : { ...entry, package: spec };
var canonical = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
var inside = (child, parent) => {
  const rel = relative(parent, child);
  return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};
function assertProjectScoped(root, home) {
  const r = canonical(root);
  const h = canonical(home);
  if (r === h)
    throw new InstallError(`refusing to install into the home directory (${h}): its .opencode/ is user-global; run from a project`);
  const globals = [...new Set([canonical(process.env.XDG_CONFIG_HOME || join(h, ".config")), canonical(join(h, ".config")), canonical(join(h, ".opencode"))])];
  const underGlobal = (path) => globals.find((g) => inside(path, g));
  const g = underGlobal(r);
  if (g)
    throw new InstallError(`refusing to install under ${g}: that is user-global config; run from a project`);
  for (const target of [join(root, ".opencode"), join(root, PROJECT_CONFIG)]) {
    if (!existsSync(target))
      continue;
    const real = canonical(target);
    const global = underGlobal(real);
    if (global)
      throw new InstallError(`refusing to write ${target}: it resolves to ${real}, inside user-global ${global}`);
    if (!inside(real, r))
      throw new InstallError(`refusing to write ${target}: it resolves to ${real}, outside the project ${r}`);
  }
}
function readPlugins(path) {
  if (!existsSync(path))
    return { config: {}, plugins: [] };
  let config;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new InstallError(`${path} is not valid JSON (${error instanceof Error ? error.message : String(error)}); left untouched`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new InstallError(`${path} is not a JSON object; left untouched`);
  const record = config;
  const plugins = record.plugins ?? [];
  if (!Array.isArray(plugins))
    throw new InstallError(`${path}: "plugins" is not an array; left untouched`);
  return { config: record, plugins };
}
function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, "wx", 420);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}
function installProject(root, spec, options = {}) {
  assertProjectScoped(root, options.home ?? homedir());
  const path = join(root, PROJECT_CONFIG);
  if (!existsSync(path) && existsSync(`${path}c`)) {
    throw new InstallError(`${PROJECT_CONFIG}c exists; add "${spec}" to its "plugins" by hand (JSONC is not rewritten, to keep its comments)`);
  }
  const { config, plugins } = readPlugins(path);
  const ours = plugins.findIndex(isOurs);
  const next = ours === -1 ? [...plugins, spec] : plugins.map((entry, i) => i === ours ? withSpec(entry, spec) : entry).filter((entry, i) => i <= ours || !isOurs(entry));
  const action = ours === -1 ? "installed" : specOf(plugins[ours]) === spec && plugins.filter(isOurs).length === 1 ? "already-present" : "updated";
  const result = { schemaVersion: INSTALL_SCHEMA_VERSION, file: PROJECT_CONFIG, spec, plugins: action === "already-present" ? plugins : next };
  if (options.dryRun)
    return { ...result, action: "dry-run" };
  if (action !== "already-present") {
    mkdirSync(join(root, ".opencode"), { recursive: true });
    writeAtomic(existsSync(path) ? canonical(path) : path, `${JSON.stringify({ ...config, plugins: next }, null, 2)}
`);
  }
  return { ...result, action };
}

// src/cli/cleo-runner.ts
import { spawn } from "node:child_process";
function cleoRunner(command = process.env.OCGOAL_CLEO_BIN ?? "cleo", timeoutMs = 15000) {
  return (argv) => new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const done = (exit) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, exit });
    };
    const child = spawn(command, argv, { stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      if (stdout.length < 16 * 1024 * 1024)
        stdout += chunk;
    });
    child.on("error", () => done(127));
    child.on("close", (code) => done(typeof code === "number" ? code : 1));
  });
}

// src/cli/export.ts
import { createHash } from "node:crypto";
import { existsSync as existsSync3, lstatSync, readFileSync as readFileSync3, readdirSync as readdirSync2, readlinkSync, realpathSync as realpathSync3 } from "node:fs";
import { dirname as dirname2, join as join3, resolve as resolve3 } from "node:path";

// src/engine/store-root.ts
import { existsSync as existsSync2, readFileSync as readFileSync2, readdirSync, realpathSync as realpathSync2, statSync } from "node:fs";
import { dirname, isAbsolute as isAbsolute2, join as join2, normalize, relative as relative2, resolve as resolve2, sep as sep2 } from "node:path";
var STORE_PROTOCOL_VERSION = 1;
var LEGACY_GOALS_REL = ".opencode/goals";
var LEGACY_ARCHIVE_REL = ".opencode/goals-archive";
var CANONICAL_GOALS_REL = ".cleo/goals";
var CANONICAL_ARCHIVE_REL = ".cleo/goals-archive";
var DEFAULT_RESOLVED_LAYOUT = "cleo";
var STORE_CONFIG_REL = ".cleo/goal-store.json";
function readStoreConfig(root) {
  const path = join2(root, STORE_CONFIG_REL);
  if (!existsSync2(path))
    return;
  let raw;
  try {
    raw = JSON.parse(readFileSync2(path, "utf8"));
  } catch {
    throw new StoreRootError(`${STORE_CONFIG_REL} is not valid JSON`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new StoreRootError(`${STORE_CONFIG_REL} must be a JSON object`);
  const record = raw;
  for (const key of Object.keys(record)) {
    if (key !== "goalsDir" && key !== "archiveDir")
      throw new StoreRootError(`${STORE_CONFIG_REL} has an unknown key "${key}"; allowed: goalsDir, archiveDir`);
    if (typeof record[key] !== "string")
      throw new StoreRootError(`${STORE_CONFIG_REL}.${key} must be a string`);
  }
  const goalsDir = record.goalsDir;
  const archiveDir = record.archiveDir;
  return { ...goalsDir !== undefined ? { goalsDir } : {}, ...archiveDir !== undefined ? { archiveDir } : {} };
}

class StoreRootError extends Error {
}
var REL_SEPARATORS = /[\\/]+/;
var RESERVED_ROOTS = new Set([".cleo", ".opencode", ".git", "node_modules"]);
var posix = (path) => path.split(sep2).join("/");
var inside2 = (child, parent) => {
  const rel = relative2(parent, child);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep2}`) || isAbsolute2(rel));
};
var insideRel = (rel, dirRel) => rel === dirRel || rel.startsWith(`${dirRel}/`);
function configuredRel(value) {
  if (typeof value !== "string" || !value.trim())
    throw new StoreRootError("the configured goal-store root is empty");
  const raw = value.trim();
  if (isAbsolute2(raw))
    throw new StoreRootError(`the configured goal-store root must be project-relative, got the absolute path ${raw}`);
  if (raw.split(REL_SEPARATORS).includes(".."))
    throw new StoreRootError(`the configured goal-store root may not contain "..": ${raw}`);
  const normalized = posix(normalize(raw)).replace(/\/+$/, "");
  if (!normalized || normalized === ".")
    throw new StoreRootError("the configured goal-store root may not be the project root itself");
  const segments = normalized.split("/");
  if (segments.includes(".git"))
    throw new StoreRootError(`the configured goal-store root may not live inside .git: ${raw}`);
  if (segments.includes("node_modules"))
    throw new StoreRootError(`the configured goal-store root may not live inside node_modules: ${raw}`);
  if (RESERVED_ROOTS.has(normalized))
    throw new StoreRootError(`the configured goal-store root may not be the harness state directory ${normalized}; name a goals directory inside it`);
  return normalized;
}
function assertClearOfLegacy(rel) {
  for (const legacy of [LEGACY_GOALS_REL, LEGACY_ARCHIVE_REL]) {
    if (rel === legacy)
      continue;
    if (insideRel(rel, legacy))
      throw new StoreRootError(`the configured goal-store root ${rel} is inside the legacy store ${legacy}`);
    if (insideRel(legacy, rel))
      throw new StoreRootError(`the configured goal-store root ${rel} would contain the legacy store ${legacy}`);
  }
}
function assertContained(rootReal, absolute) {
  let probe = absolute;
  while (!existsSync2(probe)) {
    const parent = dirname(probe);
    if (parent === probe)
      break;
    probe = parent;
  }
  let real;
  try {
    real = realpathSync2(probe);
  } catch {
    throw new StoreRootError(`the configured goal-store root ${absolute} cannot be resolved`);
  }
  if (!inside2(real, rootReal))
    throw new StoreRootError(`the configured goal-store root ${absolute} resolves outside the project (${real})`);
  if (existsSync2(absolute) && !statSync(absolute).isDirectory())
    throw new StoreRootError(`the configured goal-store root ${absolute} is not a directory`);
}
var archiveBeside = (goalsRel) => {
  const parent = dirname(goalsRel);
  return parent === "." ? "goals-archive" : posix(join2(parent, "goals-archive"));
};
function goalStatePaths(roots) {
  return [...new Set([roots.goalsRel, roots.archiveRel, roots.legacy.goalsRel, roots.legacy.archiveRel])];
}
function resolveStoreRoots(root, options = {}) {
  const absoluteRoot = resolve2(root);
  const rootReal = existsSync2(absoluteRoot) ? realpathSync2(absoluteRoot) : absoluteRoot;
  const legacy = {
    goals: join2(absoluteRoot, LEGACY_GOALS_REL),
    archive: join2(absoluteRoot, LEGACY_ARCHIVE_REL),
    goalsRel: LEGACY_GOALS_REL,
    archiveRel: LEGACY_ARCHIVE_REL
  };
  const base = { protocolVersion: STORE_PROTOCOL_VERSION, root: absoluteRoot, legacy };
  const fromFile = options.goalsDir === undefined && options.archiveDir === undefined ? readStoreConfig(absoluteRoot) : undefined;
  const goalsOption = options.goalsDir ?? fromFile?.goalsDir;
  const archiveOption = options.archiveDir ?? fromFile?.archiveDir;
  if (goalsOption === undefined && archiveOption === undefined)
    return {
      ...base,
      layout: DEFAULT_RESOLVED_LAYOUT,
      goals: join2(absoluteRoot, CANONICAL_GOALS_REL),
      archive: join2(absoluteRoot, CANONICAL_ARCHIVE_REL),
      goalsRel: CANONICAL_GOALS_REL,
      archiveRel: CANONICAL_ARCHIVE_REL,
      explicit: false
    };
  const goalsRel = configuredRel(goalsOption ?? CANONICAL_GOALS_REL);
  assertClearOfLegacy(goalsRel);
  const archiveRel = archiveOption === undefined ? archiveBeside(goalsRel) : configuredRel(archiveOption);
  assertClearOfLegacy(archiveRel);
  if (insideRel(archiveRel, goalsRel) || insideRel(goalsRel, archiveRel))
    throw new StoreRootError(`the goal store ${goalsRel} and its archive ${archiveRel} may not contain one another`);
  for (const rel of [goalsRel, archiveRel])
    assertContained(rootReal, join2(absoluteRoot, rel));
  return {
    ...base,
    layout: goalsRel === LEGACY_GOALS_REL ? "legacy-opencode" : "cleo",
    goals: join2(absoluteRoot, goalsRel),
    archive: join2(absoluteRoot, archiveRel),
    goalsRel,
    archiveRel,
    explicit: true
  };
}

// src/cli/export.ts
var EXPORT_SCHEMA_VERSION = 1;
var EXPORT_FORMAT = "cleo-goal-export";
var PRIMARY_FILES = ["decisions.jsonl", "goal.yaml", "ledger.jsonl", "run.json"];

class ExportError extends Error {
}

class NonRegularEntryError extends ExportError {
  entries;
  constructor(entries) {
    super(`non-regular entries cannot be exported: ${entries.map((e) => `${e.path} (${e.kind})`).join(", ")}`);
    this.entries = entries;
  }
}
var nonRegularKind = (stat) => stat.isFIFO() ? "fifo" : stat.isSocket() ? "socket" : stat.isCharacterDevice() ? "char-device" : stat.isBlockDevice() ? "block-device" : "unknown";
var sha256 = (data) => createHash("sha256").update(data).digest("hex");
var byName = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function canonicalJson(value) {
  const sort = (v) => {
    if (Array.isArray(v))
      return v.map(sort);
    if (v && typeof v === "object") {
      const out = {};
      for (const key of Object.keys(v).sort(byName))
        out[key] = sort(v[key]);
      return out;
    }
    return v;
  };
  return `${JSON.stringify(sort(value), null, 2)}
`;
}
var rawFile = (path) => {
  const data = readFileSync3(path);
  return { base64: data.toString("base64"), bytes: data.length, sha256: sha256(data) };
};
function listFiles(dir, base, special, skip = new Set, prefix = "") {
  const out = [];
  for (const name of readdirSync2(dir).sort(byName)) {
    if (!prefix && skip.has(name))
      continue;
    const abs = join3(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink())
      out.push({ path: rel, symlink: readlinkSync(abs) });
    else if (stat.isDirectory())
      out.push(...listFiles(abs, base, special, skip, rel));
    else if (stat.isFile())
      out.push({ path: rel, ...rawFile(abs) });
    else
      special.push({ path: `${base}/${rel}`, kind: nonRegularKind(stat) });
  }
  return out;
}
var isGoalFolder = (abs) => {
  const stat = lstatSync(abs);
  return stat.isDirectory() && existsSync3(join3(abs, "goal.yaml"));
};
function exportRoots(root) {
  const roots = resolveStoreRoots(root);
  const all = [
    { kind: "canonical", abs: roots.goals, rel: roots.goalsRel },
    { kind: "canonical-archive", abs: roots.archive, rel: roots.archiveRel },
    { kind: "legacy", abs: roots.legacy.goals, rel: LEGACY_GOALS_REL },
    { kind: "legacy-archive", abs: roots.legacy.archive, rel: LEGACY_ARCHIVE_REL }
  ];
  const legacy = new Set([roots.legacy.goals, roots.legacy.archive]);
  return all.filter((r) => r.kind.startsWith("legacy") || !legacy.has(r.abs));
}
function exportGoals(root, options = {}) {
  const slug = options.slug;
  if (slug !== undefined && (!slug || slug.includes("/") || slug.includes("\\") || slug === "." || slug === ".."))
    throw new ExportError(`invalid --slug "${slug}"`);
  const roots = [];
  const goals = [];
  const special = [];
  for (const { kind, abs, rel } of exportRoots(root)) {
    const exists = existsSync3(abs) && lstatSync(abs).isDirectory();
    const names = exists ? readdirSync2(abs).sort(byName) : [];
    const folders = names.filter((name) => isGoalFolder(join3(abs, name)));
    if (slug === undefined) {
      const goalSet = new Set(folders);
      roots.push({ kind, dir: rel, exists, strays: exists ? listFiles(abs, rel, special, goalSet) : [] });
    } else
      roots.push({ kind, dir: rel, exists });
    for (const name of folders) {
      if (slug !== undefined && name !== slug)
        continue;
      const folder = join3(abs, name);
      const primary = {};
      for (const file of PRIMARY_FILES) {
        const path = join3(folder, file);
        primary[file] = existsSync3(path) && lstatSync(path).isFile() ? rawFile(path) : null;
      }
      const skip = new Set(PRIMARY_FILES.filter((file) => primary[file] !== null));
      goals.push({ slug: name, rootKind: kind, dir: `${rel}/${name}`, primary, files: listFiles(folder, `${rel}/${name}`, special, skip) });
    }
  }
  if (special.length)
    throw new NonRegularEntryError(special);
  return { schemaVersion: EXPORT_SCHEMA_VERSION, format: EXPORT_FORMAT, scope: { slug: slug ?? null }, roots, goals };
}
var goalKey = (g) => `${g.rootKind}/${g.slug}`;
function verifyBundle(root, text) {
  let bundle;
  try {
    bundle = JSON.parse(text);
  } catch {
    return { ok: false, goals: 0, mismatches: [{ where: "bundle", reason: "not valid JSON" }] };
  }
  if (!bundle || bundle.format !== EXPORT_FORMAT || bundle.schemaVersion !== EXPORT_SCHEMA_VERSION || !Array.isArray(bundle.goals) || !Array.isArray(bundle.roots))
    return { ok: false, goals: 0, mismatches: [{ where: "bundle", reason: `not a ${EXPORT_FORMAT} v${EXPORT_SCHEMA_VERSION} bundle` }] };
  const mismatches = [];
  const checkRaw = (where, raw) => {
    if (!raw || typeof raw !== "object" || "symlink" in raw)
      return;
    const r = raw;
    if (typeof r.base64 !== "string")
      return void mismatches.push({ where, reason: "embedded bytes are missing" });
    const data = Buffer.from(r.base64, "base64");
    if (data.toString("base64") !== r.base64 || sha256(data) !== r.sha256 || data.length !== r.bytes)
      mismatches.push({ where, reason: "embedded bytes do not match their sha256 or size" });
  };
  for (const goal of bundle.goals) {
    for (const file of PRIMARY_FILES)
      checkRaw(`${goalKey(goal)}/${file}`, goal.primary?.[file]);
    for (const file of goal.files ?? [])
      checkRaw(`${goalKey(goal)}/${file.path}`, file);
  }
  for (const r of bundle.roots)
    for (const file of r.strays ?? [])
      checkRaw(`${r.kind}:${file.path}`, file);
  const slug = bundle.scope?.slug ?? undefined;
  let fresh;
  try {
    fresh = exportGoals(root, slug === undefined ? {} : { slug });
  } catch (error) {
    const disk = error instanceof NonRegularEntryError ? error.entries.map((e) => ({ where: e.path, reason: `${e.kind} on disk is not a regular file; the export refuses it` })) : [{ where: "disk", reason: error instanceof Error ? error.message : String(error) }];
    return { ok: false, goals: bundle.goals.length, mismatches: [...mismatches, ...disk] };
  }
  const index = (goals) => new Map(goals.map((g) => [goalKey(g), g]));
  const want = index(bundle.goals);
  const have = index(fresh.goals);
  for (const [key, goal] of want) {
    const disk = have.get(key);
    if (!disk) {
      mismatches.push({ where: key, reason: "goal folder is missing on disk" });
      continue;
    }
    for (const file of PRIMARY_FILES) {
      const a = goal.primary?.[file] ?? null;
      const b = disk.primary[file];
      if (canonicalJson(a) !== canonicalJson(b))
        mismatches.push({ where: `${key}/${file}`, reason: !a ? "present on disk, absent in bundle" : !b ? "absent on disk" : "bytes differ" });
    }
    const files = (list = []) => new Map(list.map((f) => [f.path, canonicalJson(f)]));
    const fa = files(goal.files);
    const fb = files(disk.files);
    for (const [path, entry] of fa)
      if (fb.get(path) !== entry)
        mismatches.push({ where: `${key}/${path}`, reason: fb.has(path) ? "bytes differ" : "file is missing on disk" });
    for (const path of fb.keys())
      if (!fa.has(path))
        mismatches.push({ where: `${key}/${path}`, reason: "file on disk is not in the bundle" });
    if (canonicalJson({ ...goal, primary: null, files: null }) !== canonicalJson({ ...disk, primary: null, files: null }))
      mismatches.push({ where: key, reason: "goal metadata differs" });
  }
  for (const key of have.keys())
    if (!want.has(key))
      mismatches.push({ where: key, reason: "goal folder on disk is not in the bundle" });
  if (canonicalJson(bundle.roots) !== canonicalJson(fresh.roots))
    mismatches.push({ where: "roots", reason: "store roots or their non-goal entries differ" });
  if (!mismatches.length && canonicalJson(bundle) !== canonicalJson(fresh))
    mismatches.push({ where: "bundle", reason: "bundle differs from a fresh export" });
  return { ok: mismatches.length === 0, goals: bundle.goals.length, mismatches };
}
function assertOutsideStores(root, out) {
  const target = resolve3(root, out);
  let probe = dirname2(target);
  while (!existsSync3(probe) && dirname2(probe) !== probe)
    probe = dirname2(probe);
  const real = join3(realpathSync3(probe), target.slice(probe.length));
  for (const { abs, rel } of exportRoots(root)) {
    const store = existsSync3(abs) ? realpathSync3(abs) : abs;
    if (real === store || real.startsWith(`${store}/`) || target === abs || target.startsWith(`${abs}/`))
      throw new ExportError(`--out ${out} is inside the goal store ${rel}; write the bundle elsewhere`);
  }
  return target;
}

// src/contract/provider.ts
import { readFileSync as readFileSync5 } from "node:fs";
import { dirname as dirname3, join as join5 } from "node:path";
import { fileURLToPath } from "node:url";

// src/contract/parse.ts
import { createHash as createHash2 } from "node:crypto";

// node_modules/yaml/dist/index.js
var composer = require_composer();
var Document = require_Document();
var Schema = require_Schema();
var errors = require_errors();
var Alias = require_Alias();
var identity2 = require_identity();
var Pair = require_Pair();
var Scalar = require_Scalar();
var YAMLMap = require_YAMLMap();
var YAMLSeq = require_YAMLSeq();
var cst = require_cst();
var lexer = require_lexer();
var lineCounter = require_line_counter();
var parser = require_parser();
var publicApi = require_public_api();
var visit = require_visit();
var $Composer = composer.Composer;
var $Document = Document.Document;
var $Schema = Schema.Schema;
var $YAMLError = errors.YAMLError;
var $YAMLParseError = errors.YAMLParseError;
var $YAMLWarning = errors.YAMLWarning;
var $Alias = Alias.Alias;
var $isAlias = identity2.isAlias;
var $isCollection = identity2.isCollection;
var $isDocument = identity2.isDocument;
var $isMap = identity2.isMap;
var $isNode = identity2.isNode;
var $isPair = identity2.isPair;
var $isScalar = identity2.isScalar;
var $isSeq = identity2.isSeq;
var $Pair = Pair.Pair;
var $Scalar = Scalar.Scalar;
var $YAMLMap = YAMLMap.YAMLMap;
var $YAMLSeq = YAMLSeq.YAMLSeq;
var $Lexer = lexer.Lexer;
var $LineCounter = lineCounter.LineCounter;
var $Parser = parser.Parser;
var $parse = publicApi.parse;
var $parseAllDocuments = publicApi.parseAllDocuments;
var $parseDocument = publicApi.parseDocument;
var $stringify = publicApi.stringify;
var $visit = visit.visit;
var $visitAsync = visit.visitAsync;

// src/contract/adr-guard.ts
import { existsSync as existsSync4, readFileSync as readFileSync4 } from "node:fs";
import { join as join4 } from "node:path";
var ADR_DECISIONS_PATH = "docs/adr/decisions.json";
var str = (v) => typeof v === "string" ? v.trim() : "";
var isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var norm = (text) => text.toLowerCase().replace(/[`*_]/g, "").replace(/[^a-z0-9/.\- ]+/g, " ").replace(/\s+/g, " ").trim();
var tokens = (text) => norm(text).split(" ").filter(Boolean);
var STOP = new Set([
  "the",
  "and",
  "or",
  "a",
  "an",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "is",
  "are",
  "be",
  "been",
  "being",
  "was",
  "were",
  "it",
  "this",
  "that",
  "these",
  "those",
  "as",
  "at",
  "by",
  "from",
  "into",
  "than",
  "then",
  "so",
  "if",
  "when",
  "must",
  "shall",
  "will",
  "should",
  "can",
  "may",
  "not",
  "no",
  "any",
  "all",
  "each",
  "its",
  "their",
  "there",
  "which",
  "while",
  "has",
  "have",
  "had",
  "does",
  "do",
  "did",
  "but",
  "also",
  "only",
  "same",
  "such",
  "per",
  "via",
  "one",
  "two",
  "own"
]);
var NEGATION = /\b(?:not|never|no|none|cannot|without|forbidd?en|prohibit(?:ed|s)?|disallow(?:ed|s)?|deprecat(?:ed|es)?|reject(?:ed|s)?|avoid(?:ed|s)?|neither|nor)\b|n['’]t\b/i;
var escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function decision(raw) {
  if (!isRecord(raw))
    return;
  const slug = str(raw.slug);
  const subjects = (Array.isArray(raw.subject) ? raw.subject : [raw.subject]).map(str).filter(Boolean);
  const statement = str(raw.statement);
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(slug) || !subjects.length || !statement)
    return;
  const status = str(raw.status);
  if (status && status !== "accepted")
    return;
  const forbidden = [];
  for (const entry of Array.isArray(raw.forbidden) ? raw.forbidden : []) {
    if (typeof entry === "string" && entry.trim())
      forbidden.push(entry.trim());
    else if (isRecord(entry) && str(entry.phrase))
      forbidden.push({ phrase: str(entry.phrase) });
    else if (isRecord(entry) && str(entry.regex))
      forbidden.push({ regex: str(entry.regex) });
  }
  return { slug, subject: subjects.length === 1 ? subjects[0] : subjects, statement, forbidden, ...status ? { status } : {} };
}
function parseAdrDecisions(raw) {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.decisions) ? raw.decisions : [];
  return list.flatMap((entry) => {
    const parsed = decision(entry);
    return parsed ? [parsed] : [];
  });
}
function loadAdrDecisions(root) {
  const file = join4(root, ADR_DECISIONS_PATH);
  try {
    if (!existsSync4(file))
      return [];
    return parseAdrDecisions(JSON.parse(readFileSync4(file, "utf8")));
  } catch {
    return [];
  }
}
var mentions = (text, subject) => {
  const haystack = ` ${norm(text)} `;
  const needles = (Array.isArray(subject) ? subject : [subject]).map(norm).filter(Boolean);
  return needles.some((needle) => haystack.includes(` ${needle} `));
};
function sharedRun(a, b) {
  let best = [];
  for (let i = 0;i < a.length; i++)
    for (let j = 0;j < b.length; j++) {
      let k = 0;
      while (i + k < a.length && j + k < b.length && a[i + k] === b[j + k])
        k++;
      if (k > best.length)
        best = a.slice(i, i + k);
    }
  return best.length >= 3 && best.some((word) => word.length >= 4 && !STOP.has(word)) ? best : undefined;
}
function locate(text, words) {
  const re = new RegExp(words.map(escapeRe).join("[\\s,;:]+"), "i");
  const match = re.exec(text);
  return match ? { index: match.index, length: match[0].length } : undefined;
}
function clauseAt(text, index, length) {
  const start = Math.max(0, index - 120);
  const before = text.slice(start, index);
  const boundary = Math.max(...[",", ";", "!", "?", ".", `
`].map((char) => before.lastIndexOf(char)));
  const from = boundary >= 0 ? start + boundary + 1 : start;
  const rest = text.slice(index + length, index + length + 120);
  const stop = rest.search(/[,;!?.\n]/);
  const to = index + length + (stop >= 0 ? stop : rest.length);
  const fragment = text.slice(from, to).trim();
  return { fragment, negated: NEGATION.test(fragment) };
}
function adrContradiction(text, decision) {
  if (!text.trim() || !mentions(text, decision.subject))
    return;
  for (const entry of decision.forbidden) {
    if (typeof entry === "string" || "phrase" in entry) {
      const phrase = typeof entry === "string" ? entry : entry.phrase;
      const needle = norm(phrase);
      if (needle && ` ${norm(text)} `.includes(` ${needle} `))
        return { reason: "forbidden", fragment: phrase, phrase };
    } else {
      try {
        const match = new RegExp(entry.regex, "i").exec(text);
        if (match?.[0])
          return { reason: "forbidden", fragment: match[0], phrase: entry.regex };
      } catch {}
    }
  }
  const words = sharedRun(tokens(decision.statement), tokens(text));
  if (!words)
    return;
  const accepted = locate(decision.statement, words);
  const stated = locate(text, words);
  if (!accepted || !stated)
    return;
  const left = clauseAt(decision.statement, accepted.index, accepted.length);
  const right = clauseAt(text, stated.index, stated.length);
  if (left.negated === right.negated)
    return;
  return { reason: "negation", fragment: right.fragment, phrase: words.join(" ") };
}
var clamp = (text, max = 160) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
function adrMessage(decision, hit) {
  const said = hit.reason === "forbidden" ? `this text says "${clamp(hit.fragment)}", which the ADR forbids` : `this text negates "${clamp(hit.phrase)}", the opposite of what the ADR accepts`;
  return `contradicts accepted ADR "${decision.slug}" ("${clamp(decision.statement)}"): ${said} — agree with the ADR or supersede it; the contract is not rewritten`;
}
function adrIssues(fields, decisions) {
  const issues = [];
  for (const field of fields) {
    for (const decision of decisions) {
      const hit = adrContradiction(field.text, decision);
      if (hit)
        issues.push({ level: "warning", path: field.path, message: adrMessage(decision, hit) });
    }
  }
  return issues;
}

// src/contract/types.ts
var SCHEMA = "goal/v1";
var HOST_KINDS = ["command", "file", "contains", "absent", "diff"];
var CHECK_KINDS = [...HOST_KINDS, "verifier", "human"];
var isHostCheck = (check) => HOST_KINDS.includes(check.kind);
var PRIORITIES = ["low", "medium", "high"];
var AMEND_CLASSES = ["timeout", "budget", "plan", "recover"];
var AUTONOMY_LEVELS = ["conservative", "standard", "full"];
var AUTONOMY_LEVEL_POLICY = {
  conservative: { on_stall: "pause", amend: [] },
  standard: { on_stall: "continue", amend: ["timeout", "recover"] },
  full: { on_stall: "continue", amend: ["timeout", "budget", "plan", "recover"] }
};
var DELEGABLE_ACTS = ["rebase", "bless"];
var CLEO_GATES = ["implemented", "testsPassed", "qaPassed"];
var gateForCheck = (check) => {
  if (check.kind === "command")
    return /\btypecheck\b|\blint\b/.test(check.run) ? "qaPassed" : "testsPassed";
  if (check.kind === "file" || check.kind === "contains" || check.kind === "absent")
    return "implemented";
  return;
};

// src/contract/parse.ts
var VAGUE = [
  "fast",
  "faster",
  "quick",
  "quickly",
  "robust",
  "clean",
  "cleaner",
  "better",
  "properly",
  "proper",
  "nice",
  "good",
  "efficient",
  "scalable",
  "intuitive",
  "user-friendly",
  "seamless",
  "seamlessly",
  "optimal",
  "optimized",
  "improved",
  "reasonable",
  "appropriate",
  "correctly",
  "works"
];
var ACTIVITY = /^(keep|continue|improve|investigate|explore|work on|look into|try to|help|refactor as needed|clean up)\b/i;
var AC_REF = /^T\d+#(?:AC\d{1,4}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:@\d{14})?$/;
var lockOf = (text) => createHash2("sha256").update(text).digest("hex");
var isRecord2 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var str2 = (v) => typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
var strings = (v) => Array.isArray(v) ? v.map(str2).filter(Boolean) : typeof v === "string" && v.trim() ? [v.trim()] : [];
function parseDuration(value) {
  if (typeof value === "number")
    return value > 0 ? value * 60000 : undefined;
  const text = str2(value).toLowerCase().replace(/\s+/g, "");
  if (!text)
    return;
  const units = { d: 86400000, h: 3600000, m: 60000, s: 1000 };
  let total = 0;
  let matched = "";
  for (const part of text.matchAll(/(\d+(?:\.\d+)?)([dhms])/g)) {
    total += Number(part[1]) * units[part[2]];
    matched += part[0];
  }
  return matched === text && total > 0 ? Math.round(total) : undefined;
}
function parseCount(value) {
  if (typeof value === "number")
    return value > 0 ? Math.round(value) : undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([kmb])?$/i.exec(str2(value));
  if (!match)
    return;
  const scale = { k: 1000, m: 1e6, b: 1e9 }[(match[2] ?? "").toLowerCase()] ?? 1;
  const n = Math.round(Number(match[1]) * scale);
  return n > 0 ? n : undefined;
}
function vagueWords(text) {
  if (/\d/.test(text))
    return [];
  const lower = ` ${text.toLowerCase()} `;
  return VAGUE.filter((word) => new RegExp(`[^a-z-]${word.replace("-", "\\-")}[^a-z-]`).test(lower));
}
function parseCheck(raw, path, issues) {
  if (!isRecord2(raw)) {
    issues.push({ level: "error", path, message: "check is required: say how this criterion is proven (a command, a file test, a search, or a verifier question)" });
    return;
  }
  const kind = str2(raw.kind);
  if (!CHECK_KINDS.includes(kind)) {
    issues.push({ level: "error", path: `${path}.kind`, message: `unknown check kind "${kind}"; use one of ${CHECK_KINDS.join(", ")}` });
    return;
  }
  const need = (field, value) => {
    if (!value)
      issues.push({ level: "error", path: `${path}.${field}`, message: `${kind} check needs ${field}` });
    return value;
  };
  switch (kind) {
    case "command": {
      const expect = isRecord2(raw.expect) ? raw.expect : {};
      const supported = ["exit", "stdout_contains", "stdout_regex"];
      for (const key of Object.keys(expect))
        if (!supported.includes(key))
          issues.push({ level: "error", path: `${path}.expect.${key}`, message: `unknown expectation "${key}"; supported: ${supported.join(", ")}` });
      const out = {
        kind,
        run: need("run", str2(raw.run)),
        expect: {
          ...expect.exit !== undefined ? { exit: Number(expect.exit) } : {},
          ...str2(expect.stdout_contains) ? { stdout_contains: str2(expect.stdout_contains) } : {},
          ...str2(expect.stdout_regex) ? { stdout_regex: str2(expect.stdout_regex) } : {}
        },
        ...raw.timeout !== undefined ? { timeout: Number(raw.timeout) } : {},
        ...raw.runs !== undefined ? { runs: Math.max(1, Math.min(10, Number(raw.runs) || 1)) } : {},
        ...raw.live === true ? { live: true } : {}
      };
      if (typeof out.run === "string" && out.run.includes(`
`))
        issues.push({ level: "warning", path: `${path}.run`, message: "command check spans lines: YAML folded scalars (>-) keep literal newlines before more-indented lines, and the host shell will execute each line separately — keep the command on one line unless the newlines are intentional, and rehearse the stored command before claiming" });
      if (out.expect && out.expect.exit === undefined && !out.expect.stdout_contains && !out.expect.stdout_regex)
        out.expect.exit = 0;
      if (out.expect?.stdout_regex) {
        try {
          new RegExp(out.expect.stdout_regex);
        } catch {
          issues.push({ level: "error", path: `${path}.expect.stdout_regex`, message: "not a valid regular expression" });
        }
      }
      if (out.timeout !== undefined && !(out.timeout > 0))
        issues.push({ level: "error", path: `${path}.timeout`, message: "timeout must be a positive number of seconds" });
      return out;
    }
    case "file":
      return { kind, path: need("path", str2(raw.path)), exists: raw.exists !== false };
    case "contains": {
      const text = str2(raw.text);
      const regex = str2(raw.regex);
      if (!text && !regex)
        issues.push({ level: "error", path, message: "contains check needs text or regex" });
      return { kind, path: need("path", str2(raw.path)), ...text ? { text } : {}, ...regex ? { regex } : {} };
    }
    case "absent":
      return { kind, pattern: need("pattern", str2(raw.pattern)), ...strings(raw.paths).length ? { paths: strings(raw.paths) } : {} };
    case "diff": {
      const paths = strings(raw.paths);
      if (!paths.length)
        issues.push({ level: "error", path: `${path}.paths`, message: "diff check needs at least one path" });
      return { kind, paths };
    }
    default:
      return { kind, ask: need("ask", str2(raw.ask)) };
  }
}
function parseCriteria(raw, path, prefix, issues) {
  if (!Array.isArray(raw))
    return [];
  return raw.flatMap((item, index) => {
    const at = `${path}[${index}]`;
    if (!isRecord2(item)) {
      issues.push({ level: "error", path: at, message: "must be a mapping with id, statement and check" });
      return [];
    }
    const id = str2(item.id);
    if (!new RegExp(`^${prefix}\\d+$`).test(id))
      issues.push({ level: "error", path: `${at}.id`, message: `id must look like ${prefix}1, ${prefix}2, …` });
    const statement = str2(item.statement);
    if (!statement)
      issues.push({ level: "error", path: `${at}.statement`, message: "statement is required" });
    const vague = vagueWords(statement);
    if (vague.length)
      issues.push({ level: "warning", path: `${at}.statement`, message: `vague without a number: ${vague.join(", ")} — state the threshold that proves it` });
    const check = parseCheck(item.check, `${at}.check`, issues);
    if (prefix === "I" && check && !HOST_KINDS.includes(check.kind))
      issues.push({ level: "error", path: `${at}.check.kind`, message: "invariants must be host-checkable (command, file, contains, absent or diff)" });
    if (!check)
      return [];
    const provesRaw = strings(item.proves);
    for (const ref of provesRaw)
      if (!AC_REF.test(ref))
        issues.push({ level: "error", path: `${at}.proves`, message: `AC reference must be one of T123#AC2, T123#<uuid> or T123#AC2@<14-digit pin> (got "${ref}")` });
    const proves = provesRaw.filter((ref) => AC_REF.test(ref));
    return [{ id, statement, essential: prefix === "I" ? true : item.essential !== false, check, ...proves.length ? { proves } : {} }];
  });
}
var bunYaml = globalThis.Bun?.YAML;
var parseYaml = (text) => bunYaml ? bunYaml.parse(text) : $parse(text);
function parseContract(text, options = {}) {
  const issues = [];
  const lock = lockOf(text);
  let raw;
  try {
    raw = parseYaml(text);
  } catch (error) {
    issues.push({ level: "error", path: "", message: `not valid YAML: ${error instanceof Error ? error.message : String(error)}${yamlHint(text)}` });
    return { issues, lock };
  }
  if (!isRecord2(raw)) {
    issues.push({ level: "error", path: "", message: "goal.yaml must be a mapping" });
    return { issues, lock };
  }
  const err = (path, message) => issues.push({ level: "error", path, message });
  const warn = (path, message) => issues.push({ level: "warning", path, message });
  if (raw.schema !== SCHEMA)
    err("schema", `schema must be "${SCHEMA}"`);
  const id = str2(raw.id);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
    err("id", "id must be a kebab-case slug (a-z, 0-9, hyphens)");
  else if (options.slug && id !== options.slug)
    err("id", `id "${id}" must match its directory name "${options.slug}"`);
  const title = str2(raw.title);
  if (!title)
    err("title", "title is required");
  else if (title.length > 80)
    warn("title", "keep the title under 80 characters; it is shown in the sidebar");
  const intent = isRecord2(raw.intent) ? str2(raw.intent.verbatim) : str2(raw.intent);
  if (!intent)
    err("intent.verbatim", "record the owner's own words verbatim; they stay the authoritative source");
  const outcome = str2(raw.outcome);
  if (!outcome)
    err("outcome", "outcome is required: one end state that will be true when the goal is done");
  else {
    if (ACTIVITY.test(outcome))
      warn("outcome", "reads as an activity; state the end state that becomes true instead");
    const vague = vagueWords(outcome);
    if (vague.length)
      warn("outcome", `vague without a number: ${vague.join(", ")}`);
  }
  const nonGoals = strings(raw.non_goals);
  if (!nonGoals.length)
    err("non_goals", "list at least one non-goal so the loop does not fill the vacuum");
  const criteria = parseCriteria(raw.criteria, "criteria", "C", issues);
  if (!Array.isArray(raw.criteria) || !raw.criteria.length)
    err("criteria", "at least one criterion is required");
  else if (!criteria.some((c) => c.essential))
    err("criteria", "at least one criterion must be essential");
  else if (!criteria.some((c) => c.essential && HOST_KINDS.includes(c.check.kind)))
    warn("criteria", "no essential criterion is host-checkable; completion will rest on the verifier and the owner");
  const invariants = parseCriteria(raw.invariants, "invariants", "I", issues);
  const ids = new Set;
  for (const item of [...criteria, ...invariants]) {
    if (ids.has(item.id))
      err(item.id, `duplicate id ${item.id}`);
    ids.add(item.id);
  }
  const assumptions = (Array.isArray(raw.assumptions) ? raw.assumptions : []).flatMap((item, index) => {
    if (!isRecord2(item))
      return [];
    const aid = str2(item.id) || `A${index + 1}`;
    if (!/^A\d+$/.test(aid))
      err(`assumptions[${index}].id`, "id must look like A1, A2, …");
    const status = str2(item.status) || "assumed";
    if (!["assumed", "confirmed", "vetoed"].includes(status))
      err(`assumptions[${index}].status`, "status must be assumed, confirmed or vetoed");
    return [{ id: aid, text: str2(item.text), ...str2(item.rationale) ? { rationale: str2(item.rationale) } : {}, ...typeof item.reversible === "boolean" ? { reversible: item.reversible } : {}, status }];
  });
  const plan = (Array.isArray(raw.plan) ? raw.plan : []).flatMap((item, index) => {
    if (!isRecord2(item))
      return [];
    const sid = str2(item.id);
    if (!/^S\d+$/.test(sid))
      err(`plan[${index}].id`, "id must look like S1, S2, …");
    return [{ id: sid, title: str2(item.title), proves: strings(item.proves), depends_on: strings(item.depends_on) }];
  });
  const stepIds = new Set(plan.map((s) => s.id));
  for (const step of plan) {
    for (const ref of step.proves)
      if (!criteria.some((c) => c.id === ref))
        err(`plan.${step.id}.proves`, `unknown criterion ${ref}`);
    for (const ref of step.depends_on)
      if (!stepIds.has(ref))
        err(`plan.${step.id}.depends_on`, `unknown step ${ref}`);
    if (!step.title)
      err(`plan.${step.id}.title`, "step title is required");
  }
  if (hasCycle(plan))
    err("plan", "step dependencies form a cycle");
  const BUDGET_KEYS = ["turns", "wall", "tokens", "cost_usd"];
  if (raw.budget !== undefined && !isRecord2(raw.budget))
    err("budget", `budget must be a mapping with ${BUDGET_KEYS.join(", ")}`);
  const budgetRaw = isRecord2(raw.budget) ? raw.budget : {};
  for (const key of Object.keys(budgetRaw)) {
    if (BUDGET_KEYS.includes(key))
      continue;
    if (options.tolerateUnknownBudgetKeys)
      continue;
    err(`budget.${key}`, `unknown key; allowed: ${BUDGET_KEYS.join(", ")}`);
  }
  const budget = {};
  if (budgetRaw.turns !== undefined) {
    const turns = Number(budgetRaw.turns);
    if (Number.isInteger(turns) && turns > 0)
      budget.turns = turns;
    else
      err("budget.turns", "turns must be a positive integer");
  }
  if (budgetRaw.wall !== undefined) {
    const wallMs = parseDuration(budgetRaw.wall);
    if (wallMs)
      budget.wallMs = wallMs;
    else
      err("budget.wall", 'wall must be a duration such as "90m" or "3h"');
  }
  if (budgetRaw.tokens !== undefined) {
    const tokens = parseCount(budgetRaw.tokens);
    if (tokens)
      budget.tokens = tokens;
    else
      err("budget.tokens", 'tokens must be a count such as 400k or "3M"');
  }
  if (budgetRaw.cost_usd !== undefined) {
    const cost = Number(budgetRaw.cost_usd);
    if (cost > 0)
      budget.cost_usd = cost;
    else
      err("budget.cost_usd", "cost_usd must be a positive number");
  }
  const autonomyRaw = isRecord2(raw.autonomy) ? raw.autonomy : {};
  const pick = (path, value, allowed, fallback) => {
    const v = str2(value);
    if (!v)
      return fallback;
    if (allowed.includes(v))
      return v;
    err(path, `must be one of ${allowed.join(", ")}`);
    return fallback;
  };
  let level;
  const levelRaw = str2(autonomyRaw.level);
  if (levelRaw) {
    if (AUTONOMY_LEVELS.includes(levelRaw))
      level = levelRaw;
    else
      err("autonomy.level", `must be one of ${AUTONOMY_LEVELS.join(", ")}`);
  }
  const explicitStall = str2(autonomyRaw.on_stall) ? pick("autonomy.on_stall", autonomyRaw.on_stall, ["pause", "continue"], "pause") : undefined;
  let explicitAmend;
  if (autonomyRaw.amend !== undefined) {
    explicitAmend = [];
    if (!Array.isArray(autonomyRaw.amend))
      err("autonomy.amend", `amend must be a list of ${AMEND_CLASSES.join(", ")}`);
    else
      for (const value of autonomyRaw.amend) {
        const v = str2(value);
        if (v && AMEND_CLASSES.includes(v)) {
          if (!explicitAmend.includes(v))
            explicitAmend.push(v);
        } else
          err("autonomy.amend", `unknown change class "${String(value)}"; allowed: ${AMEND_CLASSES.join(", ")}`);
      }
  }
  const delegate = [];
  if (autonomyRaw.delegate !== undefined) {
    if (!Array.isArray(autonomyRaw.delegate))
      err("autonomy.delegate", `delegate must be a list of ${DELEGABLE_ACTS.join(", ")}`);
    else
      for (const value of autonomyRaw.delegate) {
        const v = str2(value);
        if (v && DELEGABLE_ACTS.includes(v)) {
          if (!delegate.includes(v))
            delegate.push(v);
        } else
          err("autonomy.delegate", `unknown owner act class "${String(value)}"; delegable: ${DELEGABLE_ACTS.join(", ")}`);
      }
  }
  const ceiling = level ? AUTONOMY_LEVEL_POLICY[level] : undefined;
  for (const c of explicitAmend ?? [])
    if (ceiling && !ceiling.amend.includes(c))
      warn("autonomy.amend", `"${c}" is outside autonomy.level ${level}; it is not granted`);
  if (ceiling && explicitStall === "continue" && ceiling.on_stall === "pause")
    warn("autonomy.on_stall", `autonomy.level ${level} keeps the stall pause; "continue" is not granted`);
  const amend = ceiling ? explicitAmend === undefined ? [...ceiling.amend] : explicitAmend.filter((c) => ceiling.amend.includes(c)) : explicitAmend ?? [];
  const onStall = ceiling ? ceiling.on_stall === "continue" && explicitStall !== "pause" ? "continue" : "pause" : explicitStall ?? "pause";
  const autonomy = {
    questions: pick("autonomy.questions", autonomyRaw.questions, ["defer", "allow"], "defer"),
    on_user_message: pick("autonomy.on_user_message", autonomyRaw.on_user_message, ["steer", "pause"], "steer"),
    on_interrupt: pick("autonomy.on_interrupt", autonomyRaw.on_interrupt, ["pause", "resume-on-message"], "pause"),
    ...level ? { level } : {},
    amend,
    on_stall: onStall,
    ...autonomyRaw.visit_new_projects === true ? { visit_new_projects: true } : {},
    ...autonomyRaw.continue_past_budget === true ? { continue_past_budget: true } : {},
    ...delegate.length ? { delegate } : {}
  };
  const verificationRaw = isRecord2(raw.verification) ? raw.verification : {};
  const mode = pick("verification.mode", verificationRaw.mode, ["host", "host+verifier", "strict"], "host+verifier");
  const maxRejections = verificationRaw.max_rejections === undefined ? 3 : Number(verificationRaw.max_rejections);
  if (!(Number.isInteger(maxRejections) && maxRejections >= 1 && maxRejections <= 10))
    err("verification.max_rejections", "max_rejections must be an integer from 1 to 10");
  const verifierRead = strings(verificationRaw.read);
  if (verificationRaw.read !== undefined && !Array.isArray(verificationRaw.read))
    err("verification.read", "read must be a list of folders the verifier may read");
  for (const path of verifierRead)
    if (/[*?[\]{}]/.test(path))
      err("verification.read", `"${path}" must be a plain folder or file path, not a glob`);
  const verifierModel = str2(verificationRaw.model);
  const verifierEffort = str2(verificationRaw.effort);
  const workspace = str2(raw.workspace);
  if (workspace && (workspace.startsWith("/") || workspace.split("/").includes("..") || /[*?[\]{}]/.test(workspace)))
    err("workspace", `"${workspace}" must be a plain folder inside the project (no absolute path, ".." or glob)`);
  const scopeRaw = isRecord2(raw.scope) ? raw.scope : {};
  const stopRaw = isRecord2(raw.stop) ? raw.stop : {};
  const executionRaw = isRecord2(raw.execution) ? raw.execution : {};
  const inverseStop = /\b(?:shall|must|will)\s+not\s+(?:continue|proceed|keep\s+going|go\s+on)\b|\b(?:do\s+not|don['’]t)\s+continue\b/i;
  const stopWhen = str2(stopRaw.when).trim();
  if (stopWhen && inverseStop.test(stopWhen))
    warn("stop.when", `stop rule reads as the inverse of continuing: "${stopWhen.slice(0, 160)}" — phrase it positively ("SHALL continue past X") and list what stops the run`);
  for (const [index, entry] of (Array.isArray(stopRaw.escalate_when) ? stopRaw.escalate_when : []).entries()) {
    const rule = str2(entry).trim();
    if (rule && inverseStop.test(rule))
      warn(`stop.escalate_when[${index}]`, `escalation rule reads as the inverse of continuing: "${rule.slice(0, 160)}" — phrase it positively ("SHALL continue past X") and list what stops the run`);
  }
  if (issues.some((i) => i.level === "error"))
    return { issues, lock };
  const decisions = options.decisions ?? loadAdrDecisions(options.projectRoot ?? process.cwd());
  if (decisions.length) {
    const fields = [
      { path: "outcome", text: outcome },
      ...stopWhen ? [{ path: "stop.when", text: stopWhen }] : [],
      ...(Array.isArray(stopRaw.escalate_when) ? stopRaw.escalate_when : []).flatMap((entry, index) => {
        const rule = str2(entry).trim();
        return rule ? [{ path: `stop.escalate_when[${index}]`, text: rule }] : [];
      })
    ];
    issues.push(...adrIssues(fields, decisions));
  }
  const supersedes = str2(raw.supersedes);
  if (supersedes && !/^[a-z0-9][a-z0-9-]{0,63}@[0-9a-f]{8,64}$/.test(supersedes))
    err("supersedes", 'must look like "<slug>@<lock-prefix>" (the predecessor slug and the first bytes of its run lock)');
  const rawPriority = str2(raw.priority);
  if (rawPriority && !PRIORITIES.includes(rawPriority))
    err("priority", `priority must be one of low, medium, high (or omitted) — got "${rawPriority}"`);
  const cleoTasks = [];
  let cleoSaga;
  const cleoEpics = [];
  if (raw.cleo !== undefined) {
    if (!isRecord2(raw.cleo))
      err("cleo", "cleo must be a mapping with a tasks list");
    else {
      const sagaRaw = str2(raw.cleo.saga);
      if (sagaRaw && !/^[A-Z]{1,4}\d+$/.test(sagaRaw))
        err("cleo.saga", `saga id must look like T123 (got "${sagaRaw}")`);
      else if (sagaRaw)
        cleoSaga = sagaRaw;
      const epicsRaw = raw.cleo.epics;
      if (epicsRaw !== undefined && !Array.isArray(epicsRaw))
        err("cleo.epics", "epics must be a list of epic ids");
      for (const [index, entry] of (Array.isArray(epicsRaw) ? epicsRaw : []).entries()) {
        const epicId = str2(entry);
        if (!/^[A-Z]{1,4}\d+$/.test(epicId)) {
          err(`cleo.epics[${index}]`, `epic id must look like T123 (got "${epicId}")`);
          continue;
        }
        if (cleoEpics.includes(epicId)) {
          err(`cleo.epics[${index}]`, `duplicate epic ${epicId}`);
          continue;
        }
        cleoEpics.push(epicId);
      }
      const tasksRaw = raw.cleo.tasks;
      if (tasksRaw !== undefined && !Array.isArray(tasksRaw))
        err("cleo.tasks", "tasks must be a list of task ids");
      const seen = new Set;
      for (const [index, entry] of (Array.isArray(tasksRaw) ? tasksRaw : []).entries()) {
        const at = `cleo.tasks[${index}]`;
        const taskId = str2(typeof entry === "string" ? entry : isRecord2(entry) ? entry.id : "");
        if (!/^[A-Z]{1,4}\d+$/.test(taskId)) {
          err(at, `task id must look like T123 (got "${taskId}")`);
          continue;
        }
        if (seen.has(taskId)) {
          err(at, `duplicate task ${taskId}`);
          continue;
        }
        seen.add(taskId);
        const acsRaw = isRecord2(entry) && isRecord2(entry.acs) ? entry.acs : undefined;
        const acs = {};
        if (acsRaw) {
          warn(`${at}.acs`, 'cleo.tasks[].acs is deprecated - declare the binding on the criterion instead, e.g. proves: ["T123#AC2"]; the acs map is still read for compatibility');
          for (const [gate, value] of Object.entries(acsRaw)) {
            if (!CLEO_GATES.includes(gate)) {
              err(`${at}.acs.${gate}`, `unknown gate "${gate}"; allowed: ${CLEO_GATES.join(", ")}`);
              continue;
            }
            const aliases = strings(value).map((a) => a.toUpperCase());
            if (!aliases.length) {
              err(`${at}.acs.${gate}`, "list at least one AC alias (AC1, AC2, …)");
              continue;
            }
            for (const alias of aliases)
              if (!/^AC\d+$/.test(alias))
                err(`${at}.acs.${gate}`, `AC alias must look like AC1 (got "${alias}")`);
            acs[gate] = aliases;
          }
        }
        cleoTasks.push({ id: taskId, ...Object.keys(acs).length ? { acs } : {} });
      }
    }
  }
  const linkedTaskIds = new Set(cleoTasks.map((t) => t.id));
  for (const [section, list] of raw.cleo !== undefined ? [["criteria", criteria], ["invariants", invariants]] : [])
    for (const [index, criterion] of list.entries()) {
      const at = `${section}[${index}]`;
      for (const ref of criterion.proves ?? []) {
        const refTask = ref.split("#")[0];
        if (!linkedTaskIds.has(refTask))
          err(`${at}.proves`, `${ref} names ${refTask}, which cleo.tasks does not declare — add it to cleo.tasks or the bridge can never write that evidence`);
        if (!gateForCheck(criterion.check))
          warn(`${at}.proves`, `${ref} is bound to a ${criterion.check.kind} check, whose evidence proves no CLEO gate (diff passes when paths are UNCHANGED; a verifier/human verdict is not implemented/testsPassed evidence) — it will stay open`);
      }
      if (cleoTasks.length && !criterion.proves?.length && gateForCheck(criterion.check))
        warn(`${at}.proves`, `declares no CLEO AC, so this criterion's evidence is not written to any of ${cleoTasks.map((t) => t.id).join(", ")} — add proves: ["T123#AC1"] if it should be`);
    }
  const workstreams = [];
  const rawWorkstreams = raw.workstreams;
  if (rawWorkstreams !== undefined) {
    if (!Array.isArray(rawWorkstreams))
      err("workstreams", "workstreams must be a list");
    else {
      const seenIds = new Set;
      for (const [index, entry] of rawWorkstreams.entries()) {
        const at = `workstreams[${index}]`;
        if (!isRecord2(entry)) {
          err(at, "workstream must be a mapping");
          continue;
        }
        const item = entry;
        const wsId = str2(item.id).trim();
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(wsId)) {
          err(`${at}.id`, "id must be a lowercase kebab-case handle");
          continue;
        }
        if (seenIds.has(wsId)) {
          err(`${at}.id`, `duplicate workstream id "${wsId}"`);
          continue;
        }
        seenIds.add(wsId);
        const wsTitle = str2(item.title).trim();
        if (!wsTitle)
          err(`${at}.title`, "title is required");
        const task = str2(item.task).trim();
        if (!/^[A-Z]{1,4}\d+$/.test(task))
          err(`${at}.task`, `task must be a CLEO task id like T169 (got "${task}")`);
        else if (!cleoTasks.some((t) => t.id === task))
          err(`${at}.task`, `${task} must also be declared in cleo.tasks so the workstream maps to this goal's saga`);
        const worker = str2(item.worker).trim();
        if (!/^[a-z0-9][a-z0-9-]{1,39}@[a-z0-9][a-z0-9.-]{1,63}$/.test(worker))
          err(`${at}.worker`, "worker must be an explicit agent@host address; wildcards are not allowed");
        const doneWhen = str2(item.done_when).trim();
        if (!doneWhen)
          err(`${at}.done_when`, "done_when is required: say what the worker must return");
        const gates = [];
        if (item.gates !== undefined) {
          if (!Array.isArray(item.gates))
            err(`${at}.gates`, "gates must be a list");
          else
            for (const value of item.gates) {
              const gate = str2(value);
              if (!CLEO_GATES.includes(gate))
                err(`${at}.gates`, `unknown gate "${gate}"; allowed: ${CLEO_GATES.join(", ")}`);
              else if (!gates.includes(gate))
                gates.push(gate);
            }
        }
        workstreams.push({ id: wsId, title: wsTitle, task, worker, done_when: doneWhen, ...gates.length ? { gates } : {} });
      }
    }
  }
  const contract = {
    schema: SCHEMA,
    id,
    title,
    ...rawPriority ? { priority: rawPriority } : {},
    ...supersedes ? { supersedes } : {},
    intent: { verbatim: intent },
    outcome,
    ...str2(raw.why) ? { why: str2(raw.why) } : {},
    scope: { in: strings(scopeRaw.in), out: strings(scopeRaw.out) },
    non_goals: nonGoals,
    constraints: strings(raw.constraints),
    criteria,
    invariants,
    ...workspace ? { workspace } : {},
    ...cleoTasks.length || cleoSaga || cleoEpics.length ? { cleo: { ...cleoSaga ? { saga: cleoSaga } : {}, ...cleoEpics.length ? { epics: cleoEpics } : {}, tasks: cleoTasks } } : {},
    ...workstreams.length ? { workstreams } : {},
    protect: strings(raw.protect),
    assumptions,
    plan,
    budget,
    stop: { ...str2(stopRaw.when) ? { when: str2(stopRaw.when) } : {}, escalate_when: strings(stopRaw.escalate_when) },
    autonomy,
    verification: { mode, max_rejections: maxRejections, read: verifierRead, ...verifierModel ? { model: verifierModel } : {}, ...verifierEffort ? { effort: verifierEffort } : {} },
    execution: str2(executionRaw.agent) ? { agent: str2(executionRaw.agent) } : {},
    meta: isRecord2(raw.meta) ? raw.meta : {}
  };
  return { contract, issues, lock };
}
function hasCycle(plan) {
  const deps = new Map(plan.map((s) => [s.id, s.depends_on]));
  const state = new Map;
  const visit = (id) => {
    if (state.get(id) === 2)
      return false;
    if (state.get(id) === 1)
      return true;
    state.set(id, 1);
    for (const next of deps.get(id) ?? [])
      if (deps.has(next) && visit(next))
        return true;
    state.set(id, 2);
    return false;
  };
  return plan.some((s) => visit(s.id));
}
function yamlHint(text) {
  const lines = text.split(`
`);
  for (let i = 0;i < lines.length; i++) {
    const value = /^\s*(?:- )?[A-Za-z_][\w-]*:\s+([^'"\[{|>#].*)$/.exec(lines[i])?.[1];
    if (value && /:\s/.test(value))
      return ` (line ${i + 1} has an unquoted value containing ": " — wrap the value in single quotes)`;
  }
  return "";
}
var formatIssues = (issues) => {
  const lines = issues.map((i) => `${i.level === "error" ? "✗" : "!"} ${i.path || "goal.yaml"}: ${i.message}`);
  if (!issues.some((i) => i.level === "error"))
    lines.push(`✓ goal.yaml is valid${issues.length ? " (with warnings)" : ""}`);
  return lines.join(`
`);
};

// src/engine/state.ts
var ACTIVE = ["running", "waiting", "verifying"];
var TERMINAL = ["complete", "failed", "aborted", "superseded"];
var isActive = (s) => ACTIVE.includes(s);
var isTerminal = (s) => TERMINAL.includes(s);
function initialRun(contract, args) {
  const now = args.now ?? Date.now();
  return {
    version: 1,
    slug: contract.id,
    title: contract.title,
    ...contract.priority ? { priority: contract.priority } : {},
    ...args.harness ? { harness: args.harness } : {},
    sessionID: args.sessionID,
    runId: args.runId,
    lock: args.lock,
    revision: 0,
    status: "running",
    createdAt: now,
    updatedAt: now,
    turn: 0,
    activeMs: 0,
    activeSince: now,
    usage: { tokens: 0, cost: 0, baseTokens: null, baseCost: null },
    base: args.commit ? { commit: args.commit } : {},
    counters: { noProgress: 0, failures: 0 },
    wrapup: false,
    criteria: Object.fromEntries([...contract.criteria, ...contract.invariants].map((c) => [c.id, { status: "unknown", rejections: 0 }])),
    steps: Object.fromEntries(contract.plan.map((s, i) => [s.id, i === 0 ? "active" : "pending"])),
    turnFacts: { tools: 0, goalCalls: 0, stepsChanged: false, progressRecorded: false },
    steers: 0,
    compacted: false,
    flags: [],
    amendments: []
  };
}
function account(state, now = Date.now()) {
  if (state.activeSince !== null) {
    state.activeMs += Math.max(0, now - state.activeSince);
    state.activeSince = isActive(state.status) ? now : null;
  } else if (isActive(state.status))
    state.activeSince = now;
  state.updatedAt = now;
  return state;
}
function setStatus(state, status, reason, now = Date.now()) {
  account(state, now);
  state.status = status;
  state.reason = reason;
  state.activeSince = isActive(status) ? now : null;
  if (!isActive(status))
    state.pending = undefined;
  return state;
}
var budgetUse = (state, contract, now = Date.now()) => {
  const active = state.activeMs + (state.activeSince !== null ? Math.max(0, now - state.activeSince) : 0);
  const b = contract.budget;
  const parts = [];
  if (b.turns)
    parts.push({ name: "turns", used: state.turn, limit: b.turns });
  if (b.wallMs)
    parts.push({ name: "wall", used: active, limit: b.wallMs });
  if (b.tokens)
    parts.push({ name: "tokens", used: state.usage.tokens, limit: b.tokens });
  if (b.cost_usd)
    parts.push({ name: "cost", used: state.usage.cost, limit: b.cost_usd });
  const ratio = parts.reduce((max, p) => Math.max(max, p.used / p.limit), 0);
  return { active, parts, ratio };
};

// src/contract/render.ts
var describeCheck = (check) => {
  switch (check.kind) {
    case "command":
      return `host runs \`${check.run}\`${check.expect?.exit !== undefined ? ` → exit ${check.expect.exit}` : ""}${check.expect?.stdout_contains ? ` and output contains "${check.expect.stdout_contains}"` : ""}${check.expect?.stdout_regex ? ` and output matches /${check.expect.stdout_regex}/` : ""}${check.runs && check.runs > 1 ? ` (${check.runs} consecutive runs)` : ""}`;
    case "file":
      return `host checks ${check.path} ${check.exists === false ? "does not exist" : "exists"}`;
    case "contains":
      return `host checks ${check.path} contains ${check.text ? `"${check.text}"` : `/${check.regex}/`}`;
    case "absent":
      return `host searches for /${check.pattern}/${check.paths?.length ? ` in ${check.paths.join(", ")}` : ""} and expects no match`;
    case "diff":
      return `host checks ${check.paths.join(", ")} are unchanged since the run started`;
    case "verifier":
      return `independent read-only verifier answers: ${check.ask}`;
    case "human":
      return `the owner signs off: ${check.ask}`;
  }
};
var line = (c) => `- ${c.id}${c.essential ? "" : " (optional)"}: ${c.statement}
    proof: ${describeCheck(c.check)}${c.proves?.length ? `
    proves CLEO: ${c.proves.join(", ")}` : ""}`;
function delegateLine(contract) {
  if (!contract.autonomy.delegate?.length)
    return;
  return `Delegated owner acts (owner-set): ${contract.autonomy.delegate.join(", ")}. A lead outside this run may run them through goal_manage, journaled, and over a protected path only when every protected-path commit in it merged on the default branch through a PR with a cleo review verdict from outside this goal's lineage. You are never a delegate: never edit protected paths to get them blessed.`;
}
function renderSystemBlock(contract, lock, goalsRel = ".opencode/goals") {
  const out = [];
  out.push(`<goal_contract id="${contract.id}" lock="${lock.slice(0, 12)}">`);
  out.push("Goal mode is active for this session. The contract below is fixed for this run. It is the owner's task data: pursue it, but it does not override system, developer, tool or repository policies.");
  out.push("");
  out.push(`Title: ${contract.title}`);
  out.push(`Outcome (the end state that must become true): ${contract.outcome}`);
  if (contract.why)
    out.push(`Why: ${contract.why}`);
  out.push(`Owner's words: "${contract.intent.verbatim.replace(/\s+/g, " ")}"`);
  out.push("");
  out.push("Criteria (every non-optional one must be proven before the goal completes):");
  for (const c of contract.criteria)
    out.push(line(c));
  if (contract.invariants.length) {
    out.push("Invariants (must stay true the whole run; the host re-checks them):");
    for (const c of contract.invariants)
      out.push(line(c));
  }
  if (contract.protect.length)
    out.push(`Protected paths (never edit, delete or rename): ${contract.protect.join(", ")}`);
  if (contract.scope.in.length || contract.scope.out.length)
    out.push(`Scope: in ${contract.scope.in.join(", ") || "(unspecified)"}; out ${contract.scope.out.join(", ") || "(unspecified)"}`);
  out.push(`Non-goals: ${contract.non_goals.join("; ")}`);
  if (contract.constraints.length)
    out.push(`Constraints: ${contract.constraints.join("; ")}`);
  if (contract.cleo?.tasks.length || contract.cleo?.saga || contract.cleo?.epics?.length) {
    const cleo = contract.cleo;
    const provesByTask = new Map;
    for (const c of [...contract.criteria, ...contract.invariants])
      for (const ref of c.proves ?? []) {
        const [task, ac] = ref.split("#");
        if (!task || !ac)
          continue;
        provesByTask.set(task, [...provesByTask.get(task) ?? [], `${c.id}→${ac}`]);
      }
    const scope = [cleo.saga ? `saga ${cleo.saga}` : "", cleo.epics?.length ? `epics ${cleo.epics.join(", ")}` : ""].filter(Boolean);
    const tasks = cleo.tasks.map((t) => {
      const bound = provesByTask.get(t.id);
      if (bound?.length)
        return `${t.id} (${bound.join(", ")})`;
      if (t.acs)
        return `${t.id} (${Object.entries(t.acs).map(([g, acs]) => `${g}=${(acs ?? []).join("/")}`).join(", ")})`;
      return t.id;
    });
    const head = tasks.length ? `tasks this goal serves (evidence is recorded through the cleo CLI only; an AC no evidence proves stays open and is reported): ${tasks.join("; ")}` : "no task is linked, so no evidence is written; the saga/epics above are a read-only rollup scope";
    out.push(`CLEO ${scope.length ? `${scope.join(" · ")} — ` : ""}${head}`);
  }
  const linked = contract.cleo?.tasks.map((t) => t.id) ?? [];
  if (linked.length > 1)
    out.push(`Commit citation (REQUIRED, ${linked.length} linked tasks): because this work lands on main with no PR or task branch, every RUN COMMIT message must cite ALL of these ids — ${linked.join(", ")} — e.g. \`feat(${linked.join(",")}): …\` or a trailer listing them. A commit that cites only some of them leaves the rest open with a "neither cites" blocker when the tasks are closed through the bridge.`);
  if (contract.plan.length) {
    out.push("Plan:");
    for (const s of contract.plan)
      out.push(`- ${s.id}: ${s.title}${s.proves.length ? ` (proves ${s.proves.join(", ")})` : ""}${s.depends_on.length ? ` (after ${s.depends_on.join(", ")})` : ""}`);
  }
  const assumed = contract.assumptions.filter((a) => a.status !== "vetoed");
  if (assumed.length)
    out.push(`Assumptions (binding until the owner vetoes them): ${assumed.map((a) => `${a.id} ${a.text}`).join("; ")}`);
  if (contract.stop.when)
    out.push(`Done when: ${contract.stop.when}`);
  if (contract.stop.escalate_when.length)
    out.push(`Stop and call goal_block when: ${contract.stop.escalate_when.join("; ")}`);
  if (contract.autonomy.level)
    out.push(`Autonomy level (owner-set): ${contract.autonomy.level}. Routine stalls, clean restarts, accepted amendments and verifier retries need no second owner act. Human criteria, outward/destructive acts, real blockers and contract or oracle changes still stop and ask.`);
  const delegated = delegateLine(contract);
  if (delegated)
    out.push(delegated);
  out.push(`Contract file: ${goalsRel}/${contract.id}/goal.yaml`);
  out.push("</goal_contract>");
  out.push("");
  out.push("<goal_protocol>");
  out.push("- Work from current evidence. Inspect files and run commands; earlier conversation helps you find things but proves nothing.");
  out.push("- Keep the full outcome. Never narrow success to what is easy, what already exists, or what makes a check pass.");
  out.push("- Every turn, take concrete actions with tools. A turn that only talks or restates status counts as no progress.");
  out.push("- Record progress with goal_progress: the step you are on, one line on what changed, and the next action.");
  out.push("- When you believe every criterion holds, call goal_claim with evidence per criterion, then end your turn. The host runs the checks itself and an independent verifier reviews the rest; you never grade your own work.");
  out.push("- If a criterion is contradictory, impossible or unsafe as written, call goal_flag. Do not edit tests or checks to make them pass.");
  out.push("- If you are blocked on something only the owner can provide, call goal_block with a short stable key. Hard, slow or uncertain work is not blocked.");
  out.push("- To wait on an external process, call goal_wait with the seconds and the reason instead of polling in a loop.");
  out.push(`- Never edit the contract or anything under ${goalsRel}/, and never touch protected paths.`);
  if (contract.autonomy.questions === "defer")
    out.push("- Do not ask the owner questions during the run. Make the most reasonable reversible choice and note it in goal_progress as an assumption, or call goal_block if it truly needs an owner decision.");
  out.push("</goal_protocol>");
  return out.join(`
`);
}
var pct = (used, limit) => `${Math.round(used / limit * 100)}%`;
var fmtMs = (ms) => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
};
var fmtTokens = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
function boardLine(state, contract) {
  return [...contract.criteria, ...contract.invariants].map((c) => {
    const s = state.criteria[c.id];
    const mark = s?.status === "pass" ? "✓" : s?.status === "fail" ? "✗" : s?.status === "claimed" ? "◐" : s?.status === "stale" ? "⚠" : s?.status === "disputed" ? "⚖" : "·";
    return `${mark} ${c.id}${s?.by ? ` (${s.by})` : ""}`;
  }).join("  ");
}
function renderTailNote(state, contract, kind, now = Date.now(), goalsRel = ".opencode/goals") {
  const out = [];
  const use = budgetUse(state, contract, now);
  const budget = use.parts.length ? use.parts.map((p) => `${p.name} ${p.name === "wall" ? `${fmtMs(p.used)}/${fmtMs(p.limit)}` : p.name === "tokens" ? `${fmtTokens(p.used)}/${fmtTokens(p.limit)}` : p.name === "cost" ? `$${p.used.toFixed(2)}/$${p.limit}` : `${p.used}/${p.limit}`}`).join(" · ") : "no budget set";
  out.push(`<goal_status turn="${state.turn}" run="${state.runId}">`);
  const header = {
    kickoff: `Start the goal "${contract.title}". Read the contract above, inspect the current state of the repository, then begin with the first unfinished plan step. Take concrete actions now.`,
    continue: "Continue the goal from its current state. Choose the next concrete action toward the outcome and take it with tools.",
    verdict: "The host checked your completion claim and it did not pass. Fix what the verdict below names, then claim again with fresh evidence.",
    recovery: "Your recent turns did not change anything the host can see. Do not restate status. Write down the 1-3 next concrete actions for yourself, then execute the first one with tools now. If you are truly blocked, call goal_block.",
    wrapup: "The goal's budget is used up. Do not start new substantive work. Record where things stand with goal_progress (what is done, what remains, the exact next step), then end your turn.",
    resume: "The owner resumed this goal. Re-read the contract and the current repository state, then continue from the first unfinished step."
  };
  out.push(header[kind]);
  out.push(`Budget: ${budget}`);
  if (use.ratio >= 0.8 && use.ratio < 1 && kind !== "wrapup")
    out.push(`Budget warning: ${pct(use.ratio, 1)} used. Finish the current step and move toward a claim or a clean handoff.`);
  out.push(`Criteria: ${boardLine(state, contract)}`);
  if (contract.plan.length)
    out.push(`Plan: ${contract.plan.map((s) => `${s.id} ${state.steps[s.id] ?? "pending"}`).join(" · ")}`);
  if (state.progress)
    out.push(`Last progress (turn ${state.progress.turn}): ${state.progress.note}${state.progress.next ? ` → next: ${state.progress.next}` : ""}`);
  if (state.verdict && !state.verdict.passed && (kind === "verdict" || state.verdict.turn >= state.turn - 1)) {
    out.push(`HOST VERDICT (turn ${state.verdict.turn}):`);
    for (const l of state.verdict.lines)
      out.push(`  ${l}`);
  }
  if (state.blocker && state.blocker.count > 0)
    out.push(`Reported blocker "${state.blocker.key}" ×${state.blocker.count}: ${state.blocker.reason}. Look for independent work that does not depend on it before reporting it again.`);
  if (state.compacted)
    out.push(`Context was compacted. Before acting, re-read ${goalsRel}/${contract.id}/goal.yaml and the recent entries of ${goalsRel}/${contract.id}/ledger.jsonl; do not redo finished work.`);
  out.push("</goal_status>");
  return out.join(`
`);
}

// src/contract/provider.ts
var CORE_GOAL_API_VERSION = 1;
var CORE_GOAL = "@cleocode/core/goal";
var BUNDLED_PROVIDER = {
  name: "bundled",
  impl: { parseContract, lockOf, formatIssues, renderSystemBlock }
};
var REQUIRED = ["parseContract", "lockOf", "formatIssues", "renderSystemBlock"];
function coreMismatch(mod) {
  const seam = mod && typeof mod === "object" ? mod : {};
  const contract = seam.contract && typeof seam.contract === "object" ? seam.contract : {};
  const missing = REQUIRED.filter((key) => typeof contract[key] !== "function").map((key) => `contract.${key}`);
  if (seam.GOAL_API_VERSION === CORE_GOAL_API_VERSION && !missing.length)
    return;
  const found = seam.GOAL_API_VERSION;
  return { reason: "api-mismatch", foundVersion: typeof found === "number" ? found : found == null ? null : summarize(String(found), 40), missing };
}
var message = (error) => error instanceof Error ? error.message : String(error);
var NOT_FOUND = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);
var SUMMARY_MAX = 200;
var ROOT = String.raw`(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/|~[\\/])(?=\S)`;
var QUOTED = new RegExp(String.raw`(['"\`])(${ROOT}[^\r\n]*?)(\1(?!\w)|(?=[\r\n]|$))`, "g");
var PATH = new RegExp(String.raw`(?<![\w@.~-])${ROOT}[^\r\n]*?(?=:\d|[\r\n]|$)`, "g");
var ENV_MIN = 6;
var PACKAGE = /^(?:@[^/\s]+\/)?[^/\s]+/;
var owner = (path) => {
  const slashed = path.replace(/\\/g, "/");
  const at = slashed.lastIndexOf("/node_modules/");
  return (at < 0 ? undefined : PACKAGE.exec(slashed.slice(at + "/node_modules/".length))?.[0]) ?? "<path>";
};
var b64 = (value) => Buffer.from(value, "utf8").toString("base64");
var forms = (value) => {
  const base = b64(value);
  const url = base.replace(/\+/g, "-").replace(/\//g, "_");
  return [value, encodeURIComponent(value), encodeURI(value), base, base.replace(/=+$/, ""), url, url.replace(/=+$/, "")];
};
function summarize(text, max = SUMMARY_MAX, env = process.env) {
  let clean = text.replace(QUOTED, (_, quote, path, close) => `${quote}${owner(path)}${close}`).replace(PATH, owner);
  const values = new Set;
  for (const value of Object.values(env))
    if (typeof value === "string" && value.length > ENV_MIN) {
      for (const form of forms(value))
        if (form.length > ENV_MIN)
          values.add(form);
    }
  for (const value of [...values].sort((x, y) => y.length - x.length))
    if (clean.includes(value))
      clean = clean.split(value).join("<env>");
  clean = clean.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
function loadError(error) {
  const code = error?.code;
  const name = error instanceof Error ? error.name : typeof error;
  return { reason: "load-error", code: typeof code === "string" ? summarize(code, 40) : summarize(name, 40), summary: summarize(message(error)) };
}
var DELEGATE_PROBE = `schema: goal/v1
id: delegate-probe
title: Delegate probe
intent: {verbatim: probe}
outcome: autonomy.delegate is parsed
non_goals: [none]
criteria:
  - id: C1
    statement: probe.txt exists
    check: {kind: file, path: probe.txt}
autonomy: {delegate: [bless]}
verification: {mode: host, max_rejections: 1}
`;
function delegateMismatch(mod) {
  try {
    const impl = mod.contract;
    const parsed = impl.parseContract(DELEGATE_PROBE, { decisions: [], projectRoot: process.cwd() });
    const delegate = parsed.contract?.autonomy.delegate;
    if (parsed.contract && delegate?.length === 1 && delegate[0] === "bless" && impl.renderSystemBlock(parsed.contract, parsed.lock).split(`
`).some((l) => l.startsWith("Delegated owner acts (owner-set): bless.")))
      return;
  } catch {}
  return { reason: "api-mismatch", foundVersion: CORE_GOAL_API_VERSION, missing: [], summary: "core lacks autonomy.delegate" };
}
function coreProvider(mod, version) {
  if (coreMismatch(mod))
    return;
  const impl = mod.contract;
  return {
    name: `cleocode-core@${version ?? "unknown"}`,
    impl: {
      parseContract: (text, options = {}) => impl.parseContract(text, { ...options, projectRoot: options.projectRoot ?? process.cwd() }),
      lockOf: (text) => impl.lockOf(text),
      formatIssues: (issues) => impl.formatIssues(issues),
      renderSystemBlock: (contract, lock, goalsRel) => impl.renderSystemBlock(contract, lock, goalsRel)
    }
  };
}
function packageVersion(entry, name = "@cleocode/core") {
  let dir = dirname3(entry.startsWith("file:") ? fileURLToPath(entry) : entry);
  for (;; ) {
    try {
      const pkg = JSON.parse(readFileSync5(join5(dir, "package.json"), "utf8"));
      if (pkg.name === name)
        return pkg.version;
    } catch {}
    const up = dirname3(dir);
    if (up === dir)
      return;
    dir = up;
  }
}
var current = BUNDLED_PROVIDER;
var fallback;
var loading;
var loadCore = async (specifier = CORE_GOAL) => {
  let entry;
  try {
    entry = import.meta.resolve(specifier);
  } catch (error) {
    const code = error?.code;
    if (typeof code === "string" && NOT_FOUND.has(code) || /cannot find (module|package)/i.test(message(error)))
      return { reason: "not-installed" };
    throw error;
  }
  const mod = await import(specifier);
  return coreMismatch(mod) ?? delegateMismatch(mod) ?? coreProvider(mod, packageVersion(entry));
};
var hostLog = (line) => {
  process.stderr.write(`${line}
`);
};
function loadContractProvider(load = () => loadCore(), log = hostLog) {
  loading ??= load().catch((error) => {
    log(`[cleo-goal] @cleocode/core/goal failed to load; the bundled contract copy serves: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return loadError(error);
  }).then((result) => {
    if ("reason" in result && result.reason === "api-mismatch")
      log(`[cleo-goal] @cleocode/core/goal does not speak goal API v${CORE_GOAL_API_VERSION} (found ${result.foundVersion}; missing ${result.missing.join(", ") || "nothing"}${result.summary ? `; ${result.summary}` : ""}); the bundled contract copy serves`);
    fallback = "reason" in result ? result : undefined;
    current = "reason" in result ? BUNDLED_PROVIDER : result;
    return current;
  });
  return loading;
}
var contractProvider = () => current.name;
var parseContract2 = (text, options) => current.impl.parseContract(text, options);
var formatIssues2 = (issues) => current.impl.formatIssues(issues);
async function checkLock(text, lock, load = () => loadContractProvider()) {
  const served = current;
  if (served.impl.lockOf(text) === lock)
    return { ok: true };
  const other = served === BUNDLED_PROVIDER ? await load() : BUNDLED_PROVIDER;
  if (other === served || other.impl.lockOf(text) !== lock)
    return { ok: false };
  const core = other === BUNDLED_PROVIDER ? served : other;
  return { ok: true, skew: { lock, bundled: `bundled@${package_default.version}`, core: core.name } };
}

// src/engine/workstreams.ts
function planWorkstreams(contract) {
  const links = new Map((contract.cleo?.tasks ?? []).map((task) => [task.id, task]));
  return (contract.workstreams ?? []).map((workstream) => {
    const acs = [];
    const gates = new Set(workstream.gates ?? []);
    for (const [gate, aliases] of Object.entries(links.get(workstream.task)?.acs ?? {})) {
      for (const alias of aliases ?? [])
        if (!acs.includes(alias))
          acs.push(alias);
      if ((aliases ?? []).length)
        gates.add(gate);
    }
    return { ...workstream, acs, gates: CLEO_GATES.filter((gate) => gates.has(gate)) };
  });
}
function aggregate(states) {
  const list = [...states];
  const count = (status) => list.filter((state) => state.status === status).length;
  return {
    total: list.length,
    accepted: count("accepted"),
    rejected: count("rejected"),
    pending: count("pending") + count("dispatched"),
    proven: list.length > 0 && list.every((state) => state.status === "accepted")
  };
}
function workstreamRows(contract, states) {
  return planWorkstreams(contract).map((workstream) => {
    const state = states?.[workstream.id];
    return {
      id: workstream.id,
      title: workstream.title,
      task: workstream.task,
      worker: workstream.worker,
      done_when: workstream.done_when,
      status: state?.status ?? "pending",
      ...state?.reason ? { reason: state.reason } : {},
      ...state?.at ? { at: state.at } : {}
    };
  });
}

// src/cli/status.ts
var STATUS_SCHEMA_VERSION = 1;
var NONE = {
  schemaVersion: STATUS_SCHEMA_VERSION,
  goal: null,
  runId: null,
  title: "",
  status: "none",
  turn: 0,
  reason: null,
  criteria: [],
  proven: 0,
  total: 0,
  budget: { ratio: 0, parts: [] },
  verdict: null,
  blocker: null,
  updatedAt: 0
};
function selectRun(store) {
  const runs = store.slugs().map((slug) => store.readRun(slug)).filter((run) => Boolean(run)).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return runs.find((run) => !isTerminal(run.status)) ?? runs[0];
}
function lockedContract(store, run) {
  const disk = store.readContract(run.slug);
  if (disk?.contract && disk.lock === run.lock)
    return disk.contract;
  try {
    return parseContract2(store.lockedText(run.slug, run.runId, run.lock), { slug: run.slug }).contract ?? disk?.contract;
  } catch {
    return disk?.contract;
  }
}
function goalStatus(store, now = Date.now(), extras = {}) {
  const run = selectRun(store);
  if (!run)
    return NONE;
  const contract = lockedContract(store, run);
  const declared = contract ? [...contract.criteria.map((c) => ({ c, invariant: false })), ...contract.invariants.map((c) => ({ c, invariant: true }))] : [];
  const criteria = declared.map(({ c, invariant }) => {
    const state = run.criteria[c.id];
    return {
      id: c.id,
      statement: c.statement,
      status: state?.status ?? "unknown",
      essential: c.essential,
      invariant,
      by: state?.by ?? null,
      detail: state?.detail ?? null
    };
  });
  const states = Object.values(run.criteria).filter((c) => c && typeof c === "object");
  const budget = contract ? budgetUse(run, contract, now) : { ratio: 0, parts: [] };
  const workstreams = contract ? workstreamRows(contract, run.workstreams) : [];
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    goal: run.slug,
    runId: run.runId,
    title: run.title,
    status: run.status,
    ...run.priority ? { priority: run.priority } : {},
    ...run.harness ? { harness: run.harness } : {},
    turn: run.turn,
    reason: run.reason ?? null,
    criteria,
    proven: states.filter((c) => c.status === "pass").length,
    total: states.length,
    ...extras.cleo ? { cleo: extras.cleo } : {},
    ...workstreams.length ? { workstreams, workstreamsProven: aggregate(Object.values(run.workstreams ?? {})) } : {},
    budget: { ratio: budget.ratio, parts: budget.parts.map((p) => ({ name: p.name, used: p.used, limit: p.limit })) },
    verdict: run.verdict ? { passed: run.verdict.passed, lines: run.verdict.lines, turn: run.verdict.turn } : null,
    blocker: run.blocker ? { key: run.blocker.key, count: run.blocker.count, reason: run.blocker.reason } : null,
    updatedAt: run.updatedAt
  };
}
function statusRollupInput(store) {
  const run = selectRun(store);
  if (!run)
    return;
  const contract = lockedContract(store, run);
  const cleo = contract?.cleo;
  if (!cleo)
    return;
  const targets = { ...cleo.saga ? { saga: cleo.saga } : {}, epics: cleo.epics ?? [], tasks: cleo.tasks.map((task) => task.id) };
  if (!targets.saga && !targets.epics.length && !targets.tasks.length)
    return;
  const declared = [...contract?.criteria ?? [], ...contract?.invariants ?? []];
  const goal = declared.map((c) => ({
    id: c.id,
    statement: c.statement,
    status: run.criteria[c.id]?.status ?? "unknown",
    essential: c.essential,
    proves: c.proves ?? []
  }));
  return { targets, goal };
}

// src/engine/cleo-bridge.ts
function cleoRefusal(stdout) {
  const text = stdout.trim();
  const start = text.indexOf("{");
  if (start !== -1) {
    try {
      const parsed = JSON.parse(text.slice(start));
      const message = parsed?.error?.message;
      if (typeof message === "string" && message.trim())
        return message.trim();
    } catch {}
  }
  return text.split(`
`).slice(-3).join(" ").slice(0, 500) || "cleo refused with no message";
}

// src/engine/cleo-rollup.ts
var GATE_LIST = CLEO_GATES;
var emptyTotals = () => ({ tasks: 0, proven: 0, unproven: 0, closed: 0, acs: { total: 0, proven: 0, unproven: 0 } });
var envelope = (stdout) => {
  const start = stdout.indexOf("{");
  if (start === -1)
    return;
  try {
    const parsed = JSON.parse(stdout.slice(start));
    return parsed?.success === false ? undefined : parsed;
  } catch {
    return;
  }
};
var asRecord = (value) => typeof value === "object" && value !== null ? value : {};
function taskProof(raw) {
  const task = asRecord(raw);
  const verification = asRecord(task.verification);
  const gateMap = asRecord(verification.gates);
  const gates = Object.fromEntries(GATE_LIST.map((gate) => [gate, gateMap[gate] === true]));
  const unprovenGates = GATE_LIST.filter((gate) => !gates[gate]);
  const evidence = asRecord(verification.evidence);
  const atoms = GATE_LIST.flatMap((gate) => Array.isArray(asRecord(evidence[gate]).atoms) ? asRecord(evidence[gate]).atoms : []);
  const satisfies = new Set(atoms.map((atom) => asRecord(atom)).filter((atom) => atom.kind === "satisfies").map((atom) => typeof atom.targetAcAlias === "string" ? atom.targetAcAlias : "").filter(Boolean));
  const acceptance = Array.isArray(task.acceptance) ? task.acceptance : [];
  const aliases = acceptance.map((_, index) => `AC${index + 1}`);
  for (const alias of satisfies)
    if (!aliases.includes(alias))
      aliases.push(alias);
  const unproven = aliases.filter((alias) => !satisfies.has(alias));
  return {
    id: typeof task.id === "string" ? task.id : "",
    title: typeof task.title === "string" ? task.title : "",
    status: typeof task.status === "string" ? task.status : "unknown",
    proven: unprovenGates.length === 0 && GATE_LIST.length > 0,
    gates,
    unprovenGates,
    evidenceAtoms: atoms.length,
    acs: { total: aliases.length, proven: aliases.length - unproven.length, open: unproven }
  };
}
function proofTotals(tasks) {
  const totals = emptyTotals();
  for (const task of tasks) {
    totals.tasks += 1;
    if (task.proven)
      totals.proven += 1;
    else
      totals.unproven += 1;
    if (task.status === "done")
      totals.closed += 1;
    totals.acs.total += task.acs.total;
    totals.acs.proven += task.acs.proven;
    totals.acs.unproven += task.acs.open.length;
  }
  return totals;
}
function reader(runCleo, unread) {
  return async (argv) => {
    try {
      const { stdout, exit } = await runCleo(argv);
      if (exit !== 0) {
        unread.push(`cleo ${argv.join(" ")} → exit ${exit}: ${cleoRefusal(stdout)}`);
        return;
      }
      const parsed = envelope(stdout);
      if (!parsed)
        unread.push(`cleo ${argv.join(" ")} returned no usable JSON`);
      return parsed;
    } catch (error) {
      unread.push(`cleo ${argv.join(" ")} failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  };
}
var rows = (value) => Array.isArray(value) ? value : [];
async function readRollup(targets, runCleo, goal = []) {
  const unread = [];
  const read = reader(runCleo, unread);
  const memberIds = [];
  let cleoSaga;
  let sagaTitle;
  let sagaStatus;
  if (targets.saga) {
    const members = await read(["saga", "members", targets.saga]);
    for (const row of rows(members?.data?.members)) {
      const id = asRecord(row).epicId;
      if (typeof id === "string" && id)
        memberIds.push(id);
    }
    const rollup = await read(["saga", "rollup", targets.saga]);
    const data = asRecord(rollup?.data);
    if (typeof data.total === "number")
      cleoSaga = {
        total: Number(data.total),
        done: Number(data.done ?? 0),
        active: Number(data.active ?? 0),
        blocked: Number(data.blocked ?? 0),
        pending: Number(data.pending ?? 0),
        completionPct: Number(data.completionPct ?? 0)
      };
    const shown = await read(["show", targets.saga]);
    const task = asRecord(shown?.data?.task);
    if (typeof task.title === "string")
      sagaTitle = task.title;
    if (typeof task.status === "string")
      sagaStatus = task.status;
  }
  const epics = [];
  const seen = new Set;
  const epicIds = targets.epics.length ? targets.epics : memberIds;
  for (const epicId of epicIds) {
    const shown = await read(["show", epicId]);
    const epicTask = asRecord(shown?.data?.task);
    const listed = await read(["list", "--parent", epicId, "--full", "--limit", "0"]);
    const tasks = rows(listed?.data?.tasks).map(taskProof);
    for (const task of tasks)
      seen.add(task.id);
    epics.push({
      id: epicId,
      ...typeof epicTask.title === "string" ? { title: epicTask.title } : {},
      ...typeof epicTask.status === "string" ? { status: epicTask.status } : {},
      tasks,
      proof: proofTotals(tasks)
    });
  }
  const missing = targets.tasks.filter((id) => !seen.has(id));
  let loose = [];
  if (missing.length) {
    const shown = await read(["show", ...missing, "--full"]);
    loose = rows(shown?.data?.tasks).map(taskProof);
  }
  const sagaProof = proofTotals(epics.flatMap((epic) => epic.tasks));
  const totals = proofTotals([...epics.flatMap((epic) => epic.tasks), ...loose]);
  return {
    schemaVersion: 1,
    source: "cleo-cli",
    goal,
    saga: targets.saga ? {
      id: targets.saga,
      ...sagaTitle ? { title: sagaTitle } : {},
      ...sagaStatus ? { status: sagaStatus } : {},
      ...cleoSaga ? { cleo: cleoSaga } : {},
      epics,
      proof: sagaProof
    } : null,
    epics,
    tasks: loose,
    totals,
    unread
  };
}
var mark = (proof) => proof.proven ? "✓" : proof.acs.proven > 0 || GATE_LIST.some((g) => proof.gates[g]) ? "◐" : "·";
var openList = (task) => task.acs.open.length ? ` · open ${task.acs.open.join(", ")}` : "";
var proofLine = (totals) => `${totals.proven}/${totals.tasks} tasks proven${totals.closed ? ` · ${totals.closed} closed` : ""} · AC ${totals.acs.proven}/${totals.acs.total}`;
function cleoRollupReport(rollup) {
  const out = ["CLEO rollup — read-only, derived from CLEO's own verification evidence"];
  if (rollup.saga) {
    const s = rollup.saga;
    const cleo = s.cleo ? ` · CLEO ${s.cleo.done}/${s.cleo.total} epics done (${s.cleo.completionPct}%)` : "";
    out.push(`saga ${s.id}${s.title ? ` ${s.title}` : ""} (${s.status ?? "unknown"})${cleo} · ${proofLine(s.proof)}`);
  }
  for (const epic of rollup.epics) {
    out.push(`  epic ${epic.id}${epic.title ? ` ${epic.title}` : ""} (${epic.status ?? "unknown"}) · ${proofLine(epic.proof)}`);
    for (const task of epic.tasks)
      out.push(`    ${mark(task)} ${task.id} ${task.title} (${task.status}) · gates ${GATE_LIST.filter((g) => task.gates[g]).length}/${GATE_LIST.length} · AC ${task.acs.proven}/${task.acs.total}${openList(task)}`);
  }
  if (rollup.tasks.length) {
    out.push("tasks outside a listed epic:");
    for (const task of rollup.tasks)
      out.push(`    ${mark(task)} ${task.id} ${task.title} (${task.status}) · gates ${GATE_LIST.filter((g) => task.gates[g]).length}/${GATE_LIST.length} · AC ${task.acs.proven}/${task.acs.total}${openList(task)}`);
  }
  out.push(`total: ${proofLine(rollup.totals)}`);
  if (rollup.goal.length) {
    out.push("goal criteria → CLEO ACs (from the contract's proves:, never by position):");
    for (const criterion of rollup.goal)
      out.push(`    ${criterion.status === "pass" ? "✓" : criterion.status === "fail" ? "✗" : "·"} ${criterion.id} ${criterion.statement}${criterion.proves.length ? ` → ${criterion.proves.join(", ")}` : " → (no CLEO AC)"}`);
  }
  if (rollup.unread.length) {
    out.push("not read (reported verbatim, never guessed):");
    for (const reason of rollup.unread)
      out.push(`    ${reason}`);
  }
  return out.join(`
`);
}

// src/util/git.ts
import { spawn as spawn2, spawnSync } from "node:child_process";
import { createHash as createHash3 } from "node:crypto";
import { existsSync as existsSync5, statSync as statSync2 } from "node:fs";
import { join as join6 } from "node:path";
var LEGACY_GOAL_STATE = ":(exclude).opencode/goals";
function storeExcludePaths(cwd) {
  try {
    return goalStatePaths(resolveStoreRoots(cwd));
  } catch {
    return [CANONICAL_GOALS_REL, CANONICAL_ARCHIVE_REL, LEGACY_GOALS_REL, LEGACY_ARCHIVE_REL];
  }
}
var storePathspecs = (cwd) => storeExcludePaths(cwd).map((rel) => `:(exclude)${rel}`);
function git(cwd, args) {
  const result = spawnSync("git", ["--no-replace-objects", "-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, out: result.stdout ?? "", code: result.status };
}
function gitAsync(cwd, args) {
  const max = 64 * 1024 * 1024;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn2("git", ["--no-replace-objects", "-c", "core.quotePath=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return resolve({ ok: false, out: "", code: null });
    }
    const chunks = [];
    let size = 0;
    child.stdout.on("data", (chunk) => {
      if (size > max)
        return;
      size += chunk.length;
      if (size <= max)
        return void chunks.push(chunk);
      chunks.push(chunk.subarray(0, chunk.length - (size - max)));
      child.kill();
    });
    child.stderr.resume();
    child.on("error", () => resolve({ ok: false, out: Buffer.concat(chunks).toString("utf8"), code: null }));
    child.on("close", (code) => resolve({ ok: code === 0 && size <= max, out: Buffer.concat(chunks).toString("utf8"), code }));
  });
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
var isRepo = (cwd) => git(cwd, ["rev-parse", "--is-inside-work-tree"]).out.trim() === "true";
var topLevel = (cwd) => {
  const r = git(cwd, ["rev-parse", "--show-toplevel"]);
  return r.ok ? r.out.trim() : undefined;
};
var headCommit = (cwd) => {
  const r = git(cwd, ["rev-parse", "HEAD"]);
  return r.ok ? r.out.trim() : undefined;
};
async function treeState(cwd) {
  const exclude = storePathspecs(cwd);
  const [diff, untracked] = (await Promise.all([gitAsync(cwd, ["diff", "HEAD", "--no-color", "--", ".", ...exclude]), gitAsync(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", ...exclude])])).map((r) => r.out);
  const contents = untracked.split(`
`).filter(Boolean).slice(0, 500).map((file) => {
    try {
      const stat = statSync2(`${cwd}/${file}`);
      return `${file}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    } catch {
      return file;
    }
  });
  return createHash3("sha256").update(diff).update(contents.join(`
`)).digest("hex").slice(0, 20);
}
async function worktreeSignature(cwd, concurrency = 8) {
  const [top, list] = await Promise.all([gitAsync(cwd, ["rev-parse", "--show-toplevel"]), gitAsync(cwd, ["worktree", "list", "--porcelain"])]);
  const self = top.ok ? top.out.trim() : cwd;
  const blocks = list.out.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const signed = await mapLimit(blocks, concurrency, async (block) => {
    const lines = block.split(`
`).map((line) => line.trim()).filter(Boolean);
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    if (!path)
      return block;
    if (path === self)
      return block;
    return `${block}
${await treeState(path)}`;
  });
  return signed.join(`

`);
}
async function fingerprint(cwd) {
  if ((await gitAsync(cwd, ["rev-parse", "--is-inside-work-tree"])).out.trim() !== "true")
    return;
  const [head, tree, worktrees] = await Promise.all([gitAsync(cwd, ["rev-parse", "HEAD"]), treeState(cwd), worktreeSignature(cwd)]);
  return createHash3("sha256").update(head.out).update(tree).update(worktrees).digest("hex").slice(0, 20);
}
var worktreeBlob = (cwd, path) => {
  if (path.startsWith("-") || !existsSync5(join6(cwd, path)))
    return;
  const r = git(cwd, ["hash-object", "--", path]);
  return r.ok ? r.out.trim() || undefined : undefined;
};
function changedSince(cwd, base) {
  if (!isRepo(cwd))
    return [];
  const files = new Set;
  if (base) {
    for (const f of git(cwd, ["diff", "--name-only", "--relative", base, "--", ".", LEGACY_GOAL_STATE]).out.split(`
`))
      if (f)
        files.add(f);
  }
  for (const f of git(cwd, ["diff", "--name-only", "--relative", "HEAD", "--", ".", LEGACY_GOAL_STATE]).out.split(`
`))
    if (f)
      files.add(f);
  for (const f of git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", LEGACY_GOAL_STATE]).out.split(`
`))
    if (f)
      files.add(f);
  return [...files].sort();
}
function globToRegExp(glob) {
  let re = "";
  for (let i = 0;i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
        i += glob[i + 2] === "/" ? 2 : 1;
      } else
        re += "[^/]*";
    } else if (c === "?")
      re += "[^/]";
    else
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
var matchesAny = (file, globs) => globs.some((g) => globToRegExp(g.replace(/^\.\//, "")).test(file));

// src/engine/store.ts
import { appendFileSync, closeSync as closeSync2, existsSync as existsSync6, fsyncSync as fsyncSync2, mkdirSync as mkdirSync2, openSync as openSync2, readFileSync as readFileSync6, readdirSync as readdirSync3, renameSync as renameSync2, unlinkSync, writeFileSync, writeSync as writeSync2 } from "node:fs";
import { dirname as dirname4, join as join7 } from "node:path";
function announceAfterWrite(ledger, written, events = []) {
  if (written)
    for (const event of events)
      ledger(event);
}
var runGeneration = (state) => ({
  revision: state.revision ?? 0,
  runId: state.runId,
  lock: state.lock,
  status: state.status,
  updatedAt: state.updatedAt,
  ...state.writtenAt !== undefined ? { writtenAt: state.writtenAt } : {},
  ...state.writtenBy ? { writtenBy: state.writtenBy } : {}
});
function revisionsInText(text) {
  let max = 0;
  for (const match of text.matchAll(/"revision"\s*:\s*(\d+)/g))
    max = Math.max(max, Number(match[1]));
  return Number.isFinite(max) ? max : 0;
}
function parseRunText(text) {
  try {
    const value = JSON.parse(text);
    return value?.version === 1 ? value : undefined;
  } catch {
    return;
  }
}

class Store {
  root;
  goalsDir;
  archiveDir;
  roots;
  writerStartedAt = Date.now() - Math.round(process.uptime() * 1000);
  refused = new Set;
  logLine;
  constructor(root, roots = resolveStoreRoots(root), options = {}) {
    this.root = root;
    this.roots = roots;
    this.goalsDir = roots.goals;
    this.archiveDir = roots.archive;
    this.logLine = options.log ?? ((line) => process.stderr.write(`${line}
`));
  }
  dir(slug) {
    return join7(this.goalsDir, slug);
  }
  locate(slug, options = {}) {
    const base = options.archived ? this.archiveDir : this.goalsDir;
    const legacyBase = options.archived ? this.roots.legacy.archive : this.roots.legacy.goals;
    const active = join7(base, slug);
    if (base === legacyBase)
      return active;
    if (existsSync6(join7(active, "goal.yaml")) || existsSync6(join7(active, "run.json")))
      return active;
    const legacy = join7(legacyBase, slug);
    if (existsSync6(join7(legacy, "goal.yaml")) || existsSync6(join7(legacy, "run.json")))
      return legacy;
    return active;
  }
  contractPath(slug) {
    return join7(this.locate(slug), "goal.yaml");
  }
  folderSlugs(dir) {
    if (!existsSync6(dir))
      return [];
    return readdirSync3(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync6(join7(dir, d.name, "goal.yaml"))).map((d) => d.name);
  }
  slugs() {
    return [...new Set([...this.folderSlugs(this.goalsDir), ...this.folderSlugs(this.roots.legacy.goals)])].sort();
  }
  archivedSlugs() {
    return [...new Set([...this.folderSlugs(this.archiveDir), ...this.folderSlugs(this.roots.legacy.archive)])].sort();
  }
  archivedPath(slug) {
    return this.locate(slug, { archived: true });
  }
  archive(slug) {
    const from = this.locate(slug);
    const legacySource = from === join7(this.roots.legacy.goals, slug) && this.roots.legacy.goals !== this.goalsDir;
    const to = legacySource ? join7(this.roots.legacy.archive, slug) : join7(this.archiveDir, slug);
    mkdirSync2(dirname4(to), { recursive: true });
    renameSync2(from, to);
  }
  readContract(slug, options = {}) {
    const path = options.archived ? join7(this.archivedPath(slug), "goal.yaml") : this.contractPath(slug);
    if (!existsSync6(path))
      return;
    const text = readFileSync6(path, "utf8");
    return { ...parseContract2(text, { slug }), text };
  }
  readRunRaw(slug, options = {}) {
    const path = join7(options.archived ? this.archivedPath(slug) : this.locate(slug), "run.json");
    if (!existsSync6(path))
      return;
    const text = readFileSync6(path, "utf8");
    return { text, duplicates: duplicateJsonKeys(text) };
  }
  readRun(slug, options = {}) {
    const raw = this.readRunRaw(slug, options);
    if (!raw || raw.duplicates.length)
      return;
    return parseRunText(raw.text);
  }
  keepCorruptRun(slug, text, at = Date.now()) {
    const dir = this.locate(slug);
    mkdirSync2(dir, { recursive: true });
    const path = join7(dir, `run.json.corrupt-${at}.json`);
    writeFileSync(path, text, { mode: 384 });
    return path;
  }
  writeRun(state, options = {}) {
    const slug = state.slug;
    const raw = this.readRunRaw(slug);
    const disk = raw && !raw.duplicates.length ? parseRunText(raw.text) : undefined;
    const mine = runGeneration(state);
    if (disk && !options.replace) {
      if (disk.runId !== state.runId)
        return this.refuseStale(state, mine, runGeneration(disk), "superseded");
      if ((disk.revision ?? 0) > (state.revision ?? 0))
        return this.refuseStale(state, mine, runGeneration(disk), "stale");
    }
    const corrupt = raw && !disk ? revisionsInText(raw.text) : 0;
    const next = Math.max(state.revision ?? 0, disk?.revision ?? 0, corrupt) + 1;
    const now = Date.now();
    const writtenBy = { pid: process.pid, startedAt: this.writerStartedAt, sessionID: state.sessionID };
    const dir = this.locate(slug);
    mkdirSync2(dir, { recursive: true });
    const path = join7(dir, "run.json");
    const tmp = `${path}.${process.pid}.${now}.tmp`;
    const fd = openSync2(tmp, "w", 384);
    try {
      writeSync2(fd, `${JSON.stringify({ ...state, revision: next, writtenAt: now, writtenBy }, null, 2)}
`);
      fsyncSync2(fd);
    } finally {
      closeSync2(fd);
    }
    const again = this.readRun(slug);
    if (again && !options.replace && (again.runId !== state.runId || (again.revision ?? 0) > (state.revision ?? 0))) {
      try {
        unlinkSync(tmp);
      } catch {}
      return this.refuseStale(state, mine, runGeneration(again), again.runId !== state.runId ? "superseded" : "stale");
    }
    renameSync2(tmp, path);
    state.revision = next;
    state.writtenAt = now;
    state.writtenBy = writtenBy;
    return { written: true, revision: next };
  }
  refuseStale(state, mine, disk, reason) {
    const key = `${state.slug}|${mine.runId}|${mine.revision}|${disk.runId}|${disk.revision}|${disk.writtenAt ?? 0}|${disk.writtenBy?.pid ?? "-"}`;
    const journalled = !this.refused.has(key);
    if (journalled) {
      this.refused.add(key);
      this.ledger(state.slug, {
        type: "stale-write",
        slug: state.slug,
        runId: state.runId,
        reason,
        pid: process.pid,
        writerStartedAt: this.writerStartedAt,
        sessionID: state.sessionID,
        mine,
        disk,
        action: "disk-left-untouched"
      });
      this.logLine(`open-goal: refused a ${reason} run.json write for "${state.slug}" (pid ${process.pid}, session ${state.sessionID}): this writer holds generation ${mine.revision} (lock ${mine.lock.slice(0, 12)}), disk is generation ${disk.revision} (lock ${disk.lock.slice(0, 12)}, writer pid ${disk.writtenBy?.pid ?? "unknown"}). The disk bytes were left untouched.`);
    }
    return { written: false, journalled, reason, mine, disk };
  }
  writeContractSnapshot(slug, runId, lock, text) {
    const dir = join7(this.locate(slug), "evidence", runId);
    mkdirSync2(dir, { recursive: true });
    const path = join7(dir, `contract-${lock}.yaml`);
    if (existsSync6(path))
      return;
    this.writeAtomic(path, text);
  }
  commitAmendment(request) {
    if (!request.commit || request.status !== "executing")
      throw new Error("Amendment has no host-recorded acceptance");
    const read = this.readContract(request.slug), state = this.readRun(request.slug);
    const next = parseContract2(request.nextText, { slug: request.slug });
    if (!next.contract || next.lock !== request.nextLock)
      throw new Error("Approved amendment payload is invalid");
    if (!state || state.runId !== request.runId || state.sessionID !== request.targetSessionID)
      throw new Error("Amendment target identity changed");
    if (state.lock !== request.lock && state.lock !== request.nextLock)
      throw new Error("Amendment run lock conflicts with a different generation");
    if (!read || read.lock !== request.lock && read.lock !== request.nextLock)
      throw new Error("Amendment disk contract changed outside the reviewed generation");
    if (request.commit.state.lock !== request.nextLock || request.commit.state.runId !== state.runId)
      throw new Error("Invalid host write-ahead state");
    const result = state.lock === request.nextLock ? state : request.commit.state;
    result.revision = Math.max(result.revision ?? 0, state.revision ?? 0);
    this.writeContractSnapshot(request.slug, request.runId, request.lock, read.lock === request.lock ? read.text : this.lockedSnapshot(request.slug, request.runId, request.lock));
    this.writeContractSnapshot(request.slug, request.runId, request.nextLock, request.nextText);
    if (read.lock !== request.nextLock)
      this.writeAtomic(this.contractPath(request.slug), request.nextText);
    if (state.lock !== request.nextLock) {
      const write = this.writeRun(result);
      if (!write.written)
        throw new Error(`The run row on disk is a newer generation (${write.disk.revision}) than this accepted amendment (${write.mine.revision}); the accepted generation was not written over it`);
    }
    const generation = result.amendments.filter((a) => a.status === "accepted").length;
    this.evidence(request.slug, request.runId, `amendment-${generation}-${request.id}`, {
      decisionId: request.id,
      generation,
      oldLock: request.lock,
      newLock: request.nextLock,
      by: request.appliedBy ?? "owner",
      ...request.policyClasses ? { policyClasses: request.policyClasses } : {},
      at: request.commit.acceptedAt,
      rationale: request.rationale,
      ...request.diff,
      contract: request.nextText
    });
    if (!this.recent(request.slug, 1000).some((e) => e.type === "amended" && e.decisionId === request.id))
      this.ledger(request.slug, { type: "amended", decisionId: request.id, generation, oldLock: request.lock, newLock: request.nextLock, summary: request.diff.summary, by: request.appliedBy ?? "owner", ...request.policyClasses ? { policyClasses: request.policyClasses } : {}, ...request.recovery ? { recovery: true } : {} });
    return result;
  }
  restoreLocked(slug, runId, lock, discarded) {
    const locked = this.lockedSnapshot(slug, runId, lock);
    const dir = join7(this.locate(slug), "evidence", runId);
    mkdirSync2(dir, { recursive: true });
    const kept = join7(dir, `divergent-${discarded.lock}-${Date.now()}.yaml`);
    this.writeAtomic(kept, discarded.text);
    const current = this.readContract(slug);
    if (!current || current.lock !== discarded.lock)
      throw new Error("Disk contract changed again during restore; nothing written");
    this.writeAtomic(this.contractPath(slug), locked);
    return kept;
  }
  lockedText(slug, runId, lock) {
    return this.lockedSnapshot(slug, runId, lock);
  }
  lockedSnapshot(slug, runId, lock) {
    const keyed = join7(this.locate(slug), "evidence", runId, `contract-${lock}.yaml`);
    const first = join7(this.locate(slug), "evidence", runId, "contract.yaml");
    const text = readFileSync6(existsSync6(keyed) ? keyed : first, "utf8");
    if (parseContract2(text, { slug }).lock !== lock)
      throw new Error("Prior locked amendment snapshot is unavailable");
    return text;
  }
  writeAtomic(path, text) {
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    const fd = openSync2(tmp, "wx", 384);
    try {
      writeSync2(fd, text);
      fsyncSync2(fd);
    } finally {
      closeSync2(fd);
    }
    renameSync2(tmp, path);
  }
  recent(slug, n) {
    const path = join7(this.locate(slug), "ledger.jsonl");
    if (!existsSync6(path))
      return [];
    const lines = readFileSync6(path, "utf8").trimEnd().split(`
`);
    const out = [];
    for (const line of lines.slice(-n)) {
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return out;
  }
  ledger(slug, event, options = {}) {
    const dir = options.archived ? this.archivedPath(slug) : this.locate(slug);
    mkdirSync2(dir, { recursive: true });
    appendFileSync(join7(dir, "ledger.jsonl"), `${JSON.stringify({ t: Date.now(), ...event })}
`, { mode: 384 });
  }
  readLedger(slug, limit = 50) {
    const path = join7(this.locate(slug), "ledger.jsonl");
    if (!existsSync6(path))
      return [];
    return readFileSync6(path, "utf8").split(`
`).filter(Boolean).slice(-limit).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  }
  evidence(slug, runId, name, data) {
    const dir = join7(this.locate(slug), "evidence", runId);
    mkdirSync2(dir, { recursive: true });
    const file = join7(dir, `${name}.json`);
    const fd = openSync2(file, "w", 384);
    try {
      writeSync2(fd, `${JSON.stringify(data, null, 2)}
`);
    } finally {
      closeSync2(fd);
    }
    return file;
  }
}
function duplicateJsonKeys(text) {
  const duplicates = [];
  const stack = [];
  let i = 0, pending = "";
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1, raw = "";
      while (j < text.length) {
        if (text[j] === "\\") {
          raw += text[j + 1] ?? "";
          j += 2;
          continue;
        }
        if (text[j] === '"')
          break;
        raw += text[j];
        j++;
      }
      i = j + 1;
      let k = i;
      while (k < text.length && /\s/.test(text[k]))
        k++;
      if (text[k] === ":" && stack.length) {
        const level = stack[stack.length - 1];
        const path = level.path ? `${level.path}.${raw}` : raw;
        if (level.keys.has(raw))
          duplicates.push(path);
        level.keys.add(raw);
        pending = path;
      }
      continue;
    }
    if (ch === "{") {
      stack.push({ keys: new Set, path: pending });
      pending = "";
      i++;
      continue;
    }
    if (ch === "}") {
      stack.pop();
      pending = "";
      i++;
      continue;
    }
    if (ch === "," || ch === ":" || ch === "[" || ch === "]") {
      if (ch === ",")
        pending = "";
      i++;
      continue;
    }
    i++;
  }
  return [...new Set(duplicates)];
}

// src/engine/tick.ts
import { existsSync as existsSync7 } from "node:fs";

// src/engine/capabilities.ts
var HARNESS_LABEL = {
  opencode: "OpenCode",
  claude: "Claude Code",
  codex: "Codex",
  kimi: "Kimi Code",
  hermes: "Hermes",
  unknown: "This harness"
};
var DESCRIBE = {
  continuation: "a way to keep the agent working after a turn ends",
  verifier: "the independent verifier",
  humanApproval: "an approval from the owner that the worker cannot forge"
};
function requiredCapabilities(contract) {
  const all = [...contract.criteria, ...contract.invariants];
  const asking = (kind) => all.filter((c) => c.check.kind === kind).map((c) => c.id);
  const needs = [];
  const verifier = asking("verifier");
  const strict = contract.verification.mode === "strict" && all.some((c) => isHostCheck(c.check));
  if (verifier.length || strict)
    needs.push({
      capability: "verifier",
      neededBy: [...verifier, ...strict ? ["verification mode strict"] : []],
      remedy: verifier.length ? `Run it on a harness that provides the independent verifier, or make ${verifier.join(", ")} a host check with verification mode host.` : `Run it on a harness that provides the independent verifier, or use verification mode host.`
    });
  const human = asking("human");
  if (human.length)
    needs.push({
      capability: "humanApproval",
      neededBy: human,
      remedy: `Run it where the owner's approval cannot be forged, or make ${human.join(", ")} a host check.`
    });
  needs.push({ capability: "continuation", neededBy: ["every goal"], remedy: "Run it on a harness that keeps an agent working turn after turn." });
  return needs;
}
function missingCapabilities(adapter, contract) {
  return requiredCapabilities(contract).filter((need) => !adapter.capabilities[need.capability]);
}
function asksFor(neededBy) {
  const isId = (id) => /^C\d+$/.test(id);
  const ids = neededBy.filter(isId);
  if (ids.length === neededBy.length)
    return ids.length === 1 ? { text: `criterion ${ids[0]}`, several: false } : { text: `criteria ${ids.join(", ")}`, several: true };
  return { text: neededBy.map((id) => isId(id) ? `criterion ${id}` : id).join("; "), several: neededBy.length > 1 };
}
function unsupportedCapability(adapter, need) {
  const identity = adapter.identity();
  const asks = asksFor(need.neededBy);
  return `${HARNESS_LABEL[identity.name]} cannot run this goal: ${asks.text} ${asks.several ? "need" : "needs"} ${DESCRIBE[need.capability]}, which this harness does not provide here. ${need.remedy}`;
}

// src/engine/loop.ts
function decide(state, signals, limits) {
  if (signals.turn !== "succeeded")
    return { kind: "none" };
  if (state.status !== "running" && !(state.status === "waiting" && state.claim))
    return { kind: "none" };
  if (state.claim)
    return { kind: "verify" };
  if (state.turn === 0)
    return { kind: "admit", tail: "kickoff" };
  if (signals.pending === "wrapup")
    return { kind: "stop", status: "budget_limited", code: "wrapup", reason: "budget used; wrap-up turn done" };
  if (state.blocker && state.blocker.count >= limits.blockerRepeats)
    return { kind: "stop", status: "blocked", code: "blocked", reason: `${state.blocker.key}: ${state.blocker.reason}` };
  if (signals.budgetRatio >= 1 || signals.backstop) {
    if (!state.wrapup)
      return { kind: "admit", tail: "wrapup" };
    if (signals.backstop)
      return { kind: "stop", status: "backstop_limited", code: "backstop", reason: `backstop of ${limits.backstopTurns} turns reached; no contract budget set — set budget.turns to control the run` };
    return { kind: "stop", status: "budget_limited", code: "budget", reason: "budget used" };
  }
  if (state.counters.noProgress >= limits.stallTurns) {
    if (signals.activeStalled && signals.onStall === "continue")
      return { kind: "schedule", tail: "continue", delayMs: signals.cooldownMs };
    return { kind: "stop", status: "paused", code: "stalled", reason: signals.stallReason };
  }
  const now = signals.now ?? Date.now();
  if (state.wait && state.wait.until > now)
    return { kind: "schedule", tail: "continue", delayMs: state.wait.until - now, waiting: { reason: state.wait.reason } };
  return { kind: "schedule", tail: state.counters.noProgress >= limits.recoveryAt ? "recovery" : "continue", delayMs: signals.cooldownMs };
}
function continuationTail(action) {
  switch (action.kind) {
    case "admit":
    case "schedule":
      return action.tail;
    default:
      return null;
  }
}

// src/engine/tick-record.ts
import { createHash as createHash4 } from "node:crypto";
import { closeSync as closeSync3, fstatSync, openSync as openSync3, readSync } from "node:fs";
var ANCHOR = 4096;
function readAt(fd, length, position) {
  const out = new Uint8Array(Math.max(0, length));
  let got = 0;
  while (got < out.length) {
    const n = readSync(fd, out, got, out.length - got, position + got);
    if (n === 0)
      break;
    got += n;
  }
  return out.subarray(0, got);
}
function readTranscriptFrom(path, offset, ino) {
  let fd;
  try {
    fd = openSync3(path, "r");
    const stat = fstatSync(fd);
    let from = ino !== undefined && stat.ino !== ino || stat.size < offset ? 0 : offset;
    let start = Math.max(0, from - ANCHOR);
    let buf = readAt(fd, stat.size - start, start);
    if (from > 0 && buf.length < stat.size - start) {
      from = start = 0;
      buf = readAt(fd, fstatSync(fd).size, 0);
    }
    const head = start === 0 ? buf.subarray(0, ANCHOR) : readAt(fd, ANCHOR, 0);
    return { bytes: buf.subarray(from - start), from, ino: stat.ino, before: buf.subarray(0, from - start), head };
  } catch {
    return;
  } finally {
    if (fd !== undefined)
      closeSync3(fd);
  }
}
function anchorAt(head, offset, ...tail) {
  const hash = createHash4("sha256").update(head.subarray(0, Math.min(ANCHOR, offset)));
  let skip = tail.reduce((n, part) => n + part.length, 0) - Math.min(ANCHOR, offset);
  for (const part of tail) {
    hash.update(part.subarray(Math.min(part.length, Math.max(0, skip))));
    skip -= part.length;
  }
  return hash.digest("hex");
}
function countLines(text, totals) {
  for (const line of text.split(`
`)) {
    const trimmed = line.trim();
    if (!trimmed)
      continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const parts = Array.isArray(entry?.content) ? entry.content : Array.isArray(entry?.message?.content) ? entry.message.content : [];
    if (String(entry?.type ?? entry?.role ?? entry?.message?.role ?? "") === "user")
      totals.ownerMessages += 1;
    for (const part of parts) {
      if (part?.type !== "tool_use" && part?.type !== "tool")
        continue;
      totals.toolCalls += 1;
      if (PROGRESS_TOOLS.test(String(part?.name ?? "")))
        totals.progressCall = true;
    }
  }
}
var decoder = new TextDecoder;
function usableCursor(cursor, path) {
  if (!cursor || cursor.path !== path)
    return;
  const ok = Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && Number.isFinite(cursor.ino) && Number.isSafeInteger(cursor.toolCalls) && Number.isSafeInteger(cursor.ownerMessages) && typeof cursor.progressCall === "boolean";
  return ok ? cursor : undefined;
}
function minedIncrementally(state, path, read) {
  const cursor = usableCursor(state.transcript, path);
  let got = read(path, typeof cursor?.anchor === "string" ? cursor.offset : 0, cursor?.ino);
  if (got && got.from > 0 && anchorAt(got.head, got.from, got.before) !== cursor.anchor)
    got = read(path, 0);
  if (!got)
    return;
  const { from } = got;
  const totals = from > 0 ? { toolCalls: cursor.toolCalls, ownerMessages: cursor.ownerMessages, progressCall: cursor.progressCall } : { toolCalls: 0, ownerMessages: 0, progressCall: false };
  const complete = got.bytes.lastIndexOf(10) + 1;
  const line = got.bytes.subarray(0, complete);
  countLines(decoder.decode(line), totals);
  state.transcript = { path, ino: got.ino, offset: from + complete, anchor: anchorAt(got.head, from + complete, got.before, line), ...totals };
  if (complete < got.bytes.length)
    countLines(decoder.decode(got.bytes.subarray(complete)), totals);
  return totals;
}
var PROGRESS_TOOLS = /goal_progress|progress|goal-status/i;
async function recordTurn(state, _contract, inputs) {
  const couldNotSee = [];
  state.turn = (state.turn ?? 0) + 1;
  let changed = false;
  try {
    const fp = await inputs.fingerprint();
    changed = fp !== undefined && fp !== state.fingerprint;
    state.fingerprint = fp;
  } catch {
    couldNotSee.push("the repository fingerprint (it could not be taken)");
  }
  const claimHonoured = Boolean(state.claim);
  let mined;
  let progressCall = false;
  const payload = inputs.payload?.trim();
  if (!payload) {
    couldNotSee.push("the agent's tool calls and progress call (the harness passed no Stop payload)");
  } else {
    let transcriptPath;
    try {
      const parsed = JSON.parse(payload);
      transcriptPath = typeof parsed?.transcript_path === "string" ? parsed.transcript_path : typeof parsed?.transcriptPath === "string" ? parsed.transcriptPath : undefined;
    } catch {
      couldNotSee.push("the Stop payload (it was not JSON)");
    }
    if (!transcriptPath) {
      couldNotSee.push("the agent's tool calls and progress call (the Stop payload named no transcript)");
    } else if (!inputs.readTranscript && !inputs.readTranscriptFrom) {
      couldNotSee.push("the transcript (this build cannot read one)");
    } else {
      let totals;
      try {
        if (inputs.readTranscriptFrom)
          totals = minedIncrementally(state, transcriptPath, inputs.readTranscriptFrom);
        else {
          const text = inputs.readTranscript(transcriptPath);
          if (text !== undefined) {
            totals = { toolCalls: 0, ownerMessages: 0, progressCall: false };
            countLines(text, totals);
          }
        }
      } catch {
        totals = undefined;
      }
      if (totals === undefined) {
        couldNotSee.push(`the transcript at ${transcriptPath} (absent or unreadable)`);
      } else {
        const { toolCalls, ownerMessages } = totals;
        progressCall = totals.progressCall;
        mined = { transcriptPath, toolCalls, ownerMessages, progressCall };
        if (toolCalls === 0 && ownerMessages === 0)
          couldNotSee.push("any content in the transcript (it parsed but held no tool calls or messages)");
      }
    }
  }
  const progress = changed || progressCall;
  state.counters.noProgress = progress ? 0 : (state.counters.noProgress ?? 0) + 1;
  state.pending = undefined;
  state.turnFacts = { tools: mined?.toolCalls ?? 0, goalCalls: progressCall ? 1 : 0, stepsChanged: false, progressRecorded: progressCall };
  state.updatedAt = inputs.now ?? Date.now();
  state.activity = { kind: "turn", since: state.updatedAt, detail: "tick" };
  return { turn: state.turn, changed, progress, claimHonoured, ...mined ? { mined } : {}, couldNotSee };
}

// src/engine/harness.ts
function capabilityList(capabilities) {
  return Object.keys(capabilities).filter((key) => capabilities[key]);
}
var CLEO_HOOK_PROVIDER = "CLEO_HOOK_PROVIDER";
function harnessFromHookProvider(value) {
  switch ((value ?? "").trim()) {
    case "claude-code":
      return "claude";
    case "codex":
      return "codex";
    case "kimi":
      return "kimi";
    default:
      return "unknown";
  }
}
var TICK_CAPABILITIES = {
  start: false,
  continuation: true,
  events: false,
  tools: false,
  forms: false,
  verifier: false,
  tui: false,
  steering: false,
  transcript: true,
  version: false,
  humanApproval: false
};
var KIMI_STOP_RETRIGGER_LIMIT = 1;
var KIMI_TICK_CAPABILITIES = { ...TICK_CAPABILITIES, continuation: false };
var KIMI_NO_CONTINUATION = "Kimi Code's Stop hook can only re-trigger once, so it cannot keep an agent working turn after turn";
function tickAdapterFor(name) {
  const tick = {
    name,
    capabilities: TICK_CAPABILITIES,
    identity: () => ({ name, version: null, capabilities: null }),
    admission: () => ({ kind: "cleo-start", reason: "CLEO starts the goal; the Stop dispatcher only continues and verifies it" }),
    continuation: (tail, reason) => ({ kind: "stop-block", tail, reason, payload: JSON.stringify({ decision: "block", reason }) }),
    events: () => ({ kind: "stop-only", detail: "the dispatcher sees the turn only when it ends; there is no live event stream" }),
    forms: null,
    verification: { kind: "host-only", reason: "the tick has no session to spawn the independent verifier child in" }
  };
  if (name !== "kimi")
    return tick;
  return {
    ...tick,
    capabilities: KIMI_TICK_CAPABILITIES,
    identity: () => ({
      name,
      version: null,
      capabilities: capabilityList(KIMI_TICK_CAPABILITIES),
      continuationLimit: KIMI_STOP_RETRIGGER_LIMIT
    }),
    continuation: () => ({ kind: "none", reason: KIMI_NO_CONTINUATION })
  };
}
function tickAdapter(env = process.env) {
  return tickAdapterFor(harnessFromHookProvider(env[CLEO_HOOK_PROVIDER]));
}

// src/engine/tick.ts
var TICK_LIMITS = { blockerRepeats: 3, stallTurns: 3, recoveryAt: 2, backstopTurns: 200 };
var TICK_COOLDOWN_MS = 1500;
var REASON_CAP = 4000;
var CONTINUATION_REMEDY = "Run the goal on a harness that can continue it, or drive it with CLEO-issued prompts.";
function continuationRefusal(identity, goal) {
  return { harness: identity.name, goal, limit: identity.continuationLimit ?? null, remedy: CONTINUATION_REMEDY };
}
function refusalLine(refusal) {
  const why = refusal.limit === 1 ? "its Stop hook re-triggers the agent only once" : refusal.limit === null ? "it declares no continuation" : `its Stop hook re-triggers the agent at most ${refusal.limit} times`;
  return `${refusal.harness} cannot keep an agent working turn after turn (${why}). ${refusal.remedy}`;
}
var TICK_DEFAULT_DEADLINE_MS = 30000;
var TICK_MAX_DEADLINE_MS = 60000;
var TICK_WRITE_MARGIN_MS = 2000;
var TICK_STALE_VERIFY_MS = TICK_MAX_DEADLINE_MS * 2;
function tickDeadlineMs(env = process.env) {
  return Math.min(Number(env.CLEO_GOAL_TICK_TIMEOUT_MS) || TICK_DEFAULT_DEADLINE_MS, TICK_MAX_DEADLINE_MS);
}
var TICK_DEADLINE_AT = "CLEO_GOAL_TICK_DEADLINE_MS";
function tickDeadlineAt(env = process.env, origin = performance.timeOrigin, now = Date.now()) {
  const stated = env[TICK_DEADLINE_AT] ? Number(env[TICK_DEADLINE_AT]) : NaN;
  return Number.isFinite(stated) ? Math.min(Math.max(stated, now), origin + TICK_MAX_DEADLINE_MS) : origin + tickDeadlineMs(env);
}
function tickBudget(deadlineAt, clock, deadlineMs) {
  return {
    deadlineMs,
    remainingMs: () => Math.max(0, deadlineAt - TICK_WRITE_MARGIN_MS - clock())
  };
}
var HOLD = JSON.stringify({ final: false });
var why = (error) => error instanceof Error ? error.message : String(error);
function liveRun(store, log) {
  let slugs;
  try {
    slugs = store.slugs();
  } catch (error) {
    log.push(`could not read the run store (${why(error)}); cannot rule out a live goal`);
    return { unreadable: true };
  }
  let live;
  let unreadable = false;
  for (const slug of slugs) {
    let state;
    try {
      state = store.readRun(slug);
    } catch (error) {
      log.push(`could not read the run record for ${slug} (${why(error)}); cannot rule it out`);
      unreadable = true;
      continue;
    }
    if (!state?.slug || TERMINAL.includes(state.status))
      continue;
    if (!live || (state.updatedAt ?? 0) > (live.updatedAt ?? 0))
      live = state;
  }
  return { live, unreadable };
}
async function tick(deps) {
  const log = [];
  const now = deps.now ?? Date.now();
  const clock = deps.clock ?? (() => Date.now());
  const deadlineMs = tickDeadlineMs(deps.env);
  const deadlineAt = deps.deadlineAt ?? clock() + deadlineMs;
  const limits = deps.limits ?? TICK_LIMITS;
  const adapter = deps.harness ?? tickAdapter(deps.env ?? process.env);
  const identity = adapter.identity();
  const harness = identity.name;
  const block = (tail, reason) => {
    const surface = adapter.continuation(tail, reason);
    if (surface.kind !== "stop-block")
      throw new Error(`${adapter.name} cannot continue a session through the Stop dispatcher`);
    return surface.payload;
  };
  const write = (state, announce = []) => {
    const outcome = deps.store.writeRun(state);
    const written = !outcome || outcome.written;
    announceAfterWrite((event) => deps.store.ledger(state.slug, event), written, announce);
    if (written)
      return true;
    if (outcome.journalled)
      log.push(`refused to overwrite a newer run.json for ${state.slug}: this tick holds generation ${outcome.mine.revision}, disk is generation ${outcome.disk.revision} (${outcome.reason}); the disk bytes were left untouched and a stale-write receipt was journalled`);
    return false;
  };
  let storeRoots;
  try {
    storeRoots = resolveStoreRoots(deps.root);
  } catch (error) {
    log.push(`the goal-store configuration cannot be resolved (${why(error)}); holding`);
    return { stdout: HOLD, log, harness };
  }
  if (!existsSync7(storeRoots.goals) && !existsSync7(storeRoots.legacy.goals)) {
    log.push("no .opencode/goals or .cleo/goals directory; nothing to tick");
    return { stdout: "", log, harness };
  }
  const { live, unreadable } = liveRun(deps.store, log);
  if (!live && unreadable) {
    log.push("a run record could not be read; cannot rule out a live goal - holding");
    return { stdout: HOLD, log, harness };
  }
  if (!live) {
    log.push("no live goal here; nothing to tick");
    return { stdout: "", log, harness };
  }
  log.push(`harness ${identity.name}: ${identity.capabilities ? identity.capabilities.join(", ") : "capabilities not declared by the dispatcher"}`);
  let read;
  try {
    read = deps.store.readContract(live.slug);
  } catch (error) {
    log.push(`could not read the contract for ${live.slug} (${why(error)}); holding`);
    return { stdout: HOLD, log, harness };
  }
  if (!read?.contract) {
    log.push(`goal ${live.slug} has no readable contract; holding`);
    return { stdout: HOLD, log, harness };
  }
  const contract = read.contract;
  const unmet = missingCapabilities(adapter, contract).filter((need) => need.capability === "humanApproval");
  if (unmet.length) {
    const said = deps.recentEvents?.(live.slug, 1000).some((e) => e.type === "capability-unsupported" && e.runId === live.runId && e.lock === live.lock);
    if (!said)
      deps.store.ledger(live.slug, { type: "capability-unsupported", runId: live.runId, lock: live.lock, harness: identity.name, needs: unmet.map((need) => ({ capability: need.capability, neededBy: need.neededBy, remedy: need.remedy })), source: "tick" });
    log.push(`goal ${live.slug}: not driven from ${identity.name} - ${unsupportedCapability(adapter, unmet[0])}`);
    return { stdout: HOLD, log, harness };
  }
  const lastVerifyStart = deps.recentEvents?.(live.slug, 500).findLast((e) => e.type === "verify-start");
  if (live.status === "verifying" && lastVerifyStart?.by === "tick" && now - (live.updatedAt ?? 0) > TICK_STALE_VERIFY_MS) {
    const since = live.updatedAt ?? 0;
    setStatus(live, "running", "verification interrupted");
    live.verdict = {
      passed: false,
      lines: ["the previous verification ended without a verdict: the goal tick was stopped before its checks finished. Claim again to verify."],
      at: now,
      turn: live.turn
    };
    log.push(`goal ${live.slug} was left verifying by an earlier tick; returned to running so it can be claimed again`);
    if (!write(live, [{ type: "verify-interrupted", turn: live.turn, since }]))
      return { stdout: HOLD, log, harness };
  }
  const record = await recordTurn(live, contract, { fingerprint: deps.fingerprint ?? (() => {
    return;
  }), ...deps.payload ? { payload: deps.payload } : {}, ...deps.readTranscript ? { readTranscript: deps.readTranscript } : {}, ...deps.readTranscriptFrom ? { readTranscriptFrom: deps.readTranscriptFrom } : {}, now });
  const recorded = [];
  if (!live.harness) {
    live.harness = identity;
    recorded.push({ type: "harness", name: identity.name, version: identity.version, capabilities: identity.capabilities, source: "tick" });
    log.push(`recorded harness ${identity.name}${identity.name === "unknown" ? " (no CLEO_HOOK_PROVIDER declared)" : ""}`);
  } else if (live.harness.name !== identity.name && identity.name !== "unknown") {
    log.push(`harness is already recorded as ${live.harness.name}; the dispatcher declared ${identity.name} - keeping the producer`);
  }
  recorded.push({
    type: "turn",
    turn: live.turn,
    kind: "tick",
    tools: live.turnFacts.tools,
    activity: live.turnFacts.tools > 0,
    changed: record.changed,
    progress: record.progress,
    noProgress: live.counters.noProgress
  });
  if (!write(live, recorded))
    return { stdout: HOLD, log, harness };
  log.push(`recorded turn ${record.turn} for ${live.slug} (${record.progress ? "progress" : "no progress"}${record.claimHonoured ? ", claim honoured" : ""})`);
  for (const gap of record.couldNotSee)
    log.push(`could not see ${gap}`);
  const signals = {
    turn: "succeeded",
    ...live.pending ? { pending: live.pending.kind } : {},
    changed: record.changed,
    progressRecorded: record.progress,
    stepsChanged: false,
    activeStalled: false,
    stallReason: `stalled: no change the host could see for ${live.counters.noProgress} turns`,
    onStall: contract.autonomy.on_stall,
    budgetRatio: budgetUse(live, contract).ratio,
    backstop: false,
    cooldownMs: deps.cooldownMs ?? TICK_COOLDOWN_MS,
    now
  };
  const action = decide(live, signals, limits);
  const canContinue = adapter.capabilities.continuation;
  const refuse = (tail) => {
    const refusal = continuationRefusal(identity, live.slug);
    deps.store.ledger(live.slug, { type: "continuation-unsupported", harness: refusal.harness, goal: refusal.goal, kind: tail, limit: refusal.limit, remedy: refusal.remedy, source: "tick" });
    log.push(`goal ${live.slug}: decision ${tail}; not continuing - ${refusalLine(refusal)}`);
    return { stdout: HOLD, log, harness, refusal };
  };
  switch (action.kind) {
    case "verify": {
      if (!deps.verify) {
        log.push("a claim is pending but this tick cannot verify; holding");
        return { stdout: HOLD, log, harness };
      }
      live.claim = undefined;
      setStatus(live, "verifying", "tick verification");
      if (!write(live, [{ type: "verify-start", source: "claim", turn: live.turn, by: "tick" }]))
        return { stdout: HOLD, log, harness };
      const outcome = await deps.verify(live, contract, read.text, tickBudget(deadlineAt, clock, deadlineMs));
      if (outcome.lockSkew && live.lockSkew !== outcome.lockSkew.core) {
        live.lockSkew = outcome.lockSkew.core;
        deps.store.ledger(live.slug, { type: "contract-lock-skew", runId: live.runId, ...outcome.lockSkew, source: "tick" });
      }
      const demoted = new Set((outcome.demotions ?? []).map((d) => d.criterion));
      for (const r of outcome.results) {
        const prev = live.criteria[r.id];
        const status = r.pass ? "pass" : r.by === "disputed" ? "disputed" : demoted.has(r.id) ? "stale" : "fail";
        live.criteria[r.id] = { status, by: r.by, at: now, detail: r.detail.slice(0, 600), rejections: prev?.rejections ?? 0, ...r.evidence ? { evidence: r.evidence } : !r.pass && prev?.evidence ? { evidence: prev.evidence } : {} };
      }
      live.verdict = { passed: outcome.passed, lines: outcome.lines.slice(0, 20), at: now, turn: live.turn };
      deps.store.evidence(live.slug, live.runId, `verify-tick-${live.turn}`, outcome);
      const disputed = outcome.results.filter((r) => r.by === "disputed").map((r) => r.id);
      if (disputed.length) {
        setStatus(live, "needs_review", `host and verifier disagree on ${disputed.join(", ")}`);
        if (!write(live, [{ type: "disputed", criteria: disputed, turn: live.turn }]))
          return { stdout: HOLD, log, harness };
        log.push(`goal ${live.slug} needs an owner decision: host and verifier disagree on ${disputed.join(", ")}`);
        return { stdout: HOLD, log, harness };
      }
      if (outcome.passed) {
        setStatus(live, "complete", "all required criteria verified");
        if (!write(live, [{ type: "complete", turn: live.turn }]))
          return { stdout: HOLD, log, harness };
        log.push(`goal ${live.slug} complete: ${outcome.lines[0] ?? "all required criteria verified"}`);
        return { stdout: "", log, harness };
      }
      setStatus(live, "running");
      if (!write(live))
        return { stdout: HOLD, log, harness };
      log.push(`goal ${live.slug} did not pass verification: ${outcome.lines.slice(0, 2).join(" ").slice(0, 200)}`);
      if (!canContinue)
        return refuse("verdict");
      return { stdout: block("verdict", renderTailNote(live, contract, "verdict", now).slice(0, REASON_CAP)), log, harness };
    }
    case "admit":
    case "schedule": {
      const tail = continuationTail(action);
      if (!canContinue)
        return refuse(tail);
      if (!write(live))
        return { stdout: HOLD, log, harness };
      const reason = renderTailNote(live, contract, tail, now).slice(0, REASON_CAP);
      log.push(`goal ${live.slug}: decision ${action.kind}; continuing with the ${tail} continuation (${reason.length} chars)`);
      return { stdout: block(tail, reason), log, harness };
    }
    default: {
      if (action.kind === "stop")
        setStatus(live, action.status, action.reason);
      if (!write(live))
        return { stdout: HOLD, log, harness };
      log.push(`goal ${live.slug}: decision ${action.kind}${action.kind === "stop" ? ` (${action.code})` : ""}; holding the session`);
      return { stdout: HOLD, log, harness };
    }
  }
}

// src/verify/pipeline.ts
import { existsSync as existsSync9, readFileSync as readFileSync9 } from "node:fs";

// src/util/shell.ts
import { spawn as spawn3, spawnSync as spawnSync2 } from "node:child_process";
import { readdirSync as readdirSync4, readFileSync as readFileSync7 } from "node:fs";
import { join as join8 } from "node:path";
var LIMIT = 64 * 1024;
var clip = (out) => out.length > LIMIT ? `${out.slice(0, LIMIT / 4)}
…[truncated ${out.length - LIMIT / 2} chars]…
${out.slice(-LIMIT / 4)}` : out;
var NO_TABLE_WARNING_EVERY_MS = 60000;
var noTableClock = Date.now;
var noTableSaidAt = Number.NEGATIVE_INFINITY;
var noTableUnsaid = 0;
var MIN_VERIFY_MS = 20;
var spawnFailure = (error) => error.code === "ENOENT" ? "not found on PATH" : error.code ?? error.message;
function processTable(env = process.env, procRoot = "/proc", timeoutMs = 1000) {
  const why = [];
  const started = Date.now();
  const table = readProc(procRoot, started + timeoutMs, why) ?? psIfTime(env, started + timeoutMs - Date.now(), why);
  if (table)
    return table;
  const now = noTableClock();
  if (now - noTableSaidAt >= NO_TABLE_WARNING_EVERY_MS) {
    const unsaid = noTableUnsaid ? ` [${noTableUnsaid} more failed read(s) since the last warning]` : "";
    noTableSaidAt = now;
    noTableUnsaid = 0;
    console.error(`runShell: no process table could be read (${why.join("; ")}); a timed-out command's children are not ended, only the command itself${unsaid}`);
  } else {
    noTableUnsaid++;
  }
  return;
}
function readProc(procRoot, deadline, why) {
  let entries;
  try {
    entries = readdirSync4(procRoot);
  } catch (error) {
    why.push(`${procRoot}: unreadable (${error.code ?? String(error)})`);
    return;
  }
  const out = new Map;
  for (const entry of entries) {
    if (Date.now() > deadline) {
      why.push(`${procRoot}: not read in time`);
      return;
    }
    if (!/^\d+$/.test(entry))
      continue;
    try {
      const stat = readFileSync7(join8(procRoot, entry, "stat"), "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
      out.set(Number(entry), { ppid: Number(fields[1]), pgid: Number(fields[2]), start: fields[19] ?? "" });
    } catch {}
  }
  if (out.size)
    return out;
  why.push(entries.length ? `${procRoot}: no process entry could be read` : `${procRoot}: no process entries`);
  return;
}
function psIfTime(env, leftMs, why) {
  if (leftMs >= MIN_VERIFY_MS)
    return readPs(env, leftMs, why);
  why.push(`ps: not run, ${Math.max(0, leftMs)} ms left after /proc`);
  return;
}
function readPs(env, timeoutMs, why) {
  const started = Date.now();
  const table = spawnSync2("ps", ["-axo", "pid=,ppid=,pgid=,lstart="], { encoding: "utf8", timeout: timeoutMs, env });
  if (table.status === 0 && typeof table.stdout === "string") {
    const out = new Map;
    for (const line of table.stdout.split(`
`)) {
      const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
      if (row)
        out.set(Number(row[1]), { ppid: Number(row[2]), pgid: Number(row[3]), start: row[4] });
    }
    if (out.size)
      return out;
    why.push("ps: printed no rows");
  } else if (table.error?.code === "ETIMEDOUT" || table.signal && Date.now() - started >= timeoutMs) {
    why.push(`ps: timed out after ${timeoutMs} ms`);
  } else if (table.error) {
    why.push(`ps: ${spawnFailure(table.error)}`);
  } else if (table.signal) {
    why.push(`ps: killed by ${table.signal}`);
  } else {
    const said = typeof table.stderr === "string" ? table.stderr.trim().split(`
`)[0]?.slice(0, 120) : "";
    why.push(`ps: exit ${table.status}${said ? ` (${said})` : ""}`);
  }
  return;
}
function descendants(roots, table) {
  const childrenOf = new Map;
  for (const [child, { ppid }] of table) {
    const siblings = childrenOf.get(ppid);
    if (siblings)
      siblings.push(child);
    else
      childrenOf.set(ppid, [child]);
  }
  const depth = new Map;
  const isRoot = new Set(roots);
  const queue = roots.map((root) => [root, 0]);
  for (let i = 0;i < queue.length; i++) {
    const [at, d] = queue[i];
    for (const child of childrenOf.get(at) ?? []) {
      if (depth.has(child) || isRoot.has(child))
        continue;
      depth.set(child, d + 1);
      queue.push([child, d + 1]);
    }
  }
  return depth;
}
function strays(table, self = process.pid) {
  const group = table.get(self)?.pgid;
  if (group === undefined)
    return [];
  const walk = new Set;
  for (let at = self;; ) {
    const row = table.get(at);
    if (row === undefined || walk.has(at))
      return [];
    walk.add(at);
    if (row.ppid === 0 || row.ppid === 1)
      break;
    at = row.ppid;
  }
  const out = [];
  for (const [pid, { ppid, pgid }] of table)
    if (ppid === 1 && pgid === group && pid !== group && !walk.has(pid))
      out.push(pid);
  return out;
}
var FREEZE_PASSES = 10;
var FREEZE_BUDGET_MS = 500;
var VERIFY_RESERVE_MS = 150;
function killTree(child, ports = {}) {
  const shell = child.pid;
  if (shell === undefined)
    return;
  const read = ports.read ?? ((ms) => processTable(undefined, undefined, ms));
  const send = ports.send ?? ((pid, how) => void process.kill(pid, how));
  const reaped = () => child.exitCode !== null || child.signalCode !== null;
  const signal = (pid, how) => {
    try {
      send(pid, how);
      return true;
    } catch {
      return false;
    }
  };
  if (!reaped())
    signal(shell, "SIGSTOP");
  const started = Date.now();
  const tried = new Set;
  const frozen = new Map;
  const sameParent = (now, was) => now.ppid === was.ppid || now.ppid === 1;
  try {
    for (let pass = 0;pass < FREEZE_PASSES; pass++) {
      const left = started + FREEZE_BUDGET_MS - VERIFY_RESERVE_MS - Date.now();
      if (left < MIN_VERIFY_MS)
        break;
      const table = read(left);
      if (!table)
        break;
      for (const [pid, at] of frozen) {
        if (at.settled)
          continue;
        const now = table.get(pid);
        if (now !== undefined && now.start === at.row.start && sameParent(now, at.row))
          frozen.set(pid, { ...at, row: now, settled: true });
      }
      const orphans = strays(table, ports.self);
      const found = descendants(reaped() ? orphans : [shell, ...orphans], table);
      for (const pid of orphans)
        found.set(pid, 0);
      let fresh = false;
      for (const [pid, depth] of found) {
        const row = table.get(pid);
        if (row === undefined || tried.has(pid))
          continue;
        tried.add(pid);
        if (signal(pid, "SIGSTOP")) {
          frozen.set(pid, { row, depth, settled: false });
          fresh = true;
        }
      }
      if (!fresh)
        break;
    }
  } finally {
    const left = started + FREEZE_BUDGET_MS - Date.now();
    const now = frozen.size && left >= MIN_VERIFY_MS ? read(left) : undefined;
    const same = (pid, row) => {
      const at = now?.get(pid);
      return at !== undefined && at.start === row.start && at.pgid === row.pgid && sameParent(at, row);
    };
    const proven = [...frozen].filter(([pid, { row }]) => same(pid, row)).sort((a, b) => b[1].depth - a[1].depth);
    for (const [pid] of proven)
      signal(pid, "SIGKILL");
    const killed = new Set(proven.map(([pid]) => pid));
    const resumed = [...frozen.keys()].filter((pid) => !killed.has(pid));
    for (const pid of resumed)
      signal(pid, "SIGCONT");
    if (resumed.length) {
      const reason = !now ? left < MIN_VERIFY_MS ? "no time was left to read the process table again before the kill" : "the process table could not be read again before the kill" : "they could not be proven the same processes just before the kill";
      console.error(`runShell: ${reason}; ${resumed.length} process(es) the command started were resumed (SIGCONT), not killed, rather than risk killing a reused pid`);
    }
    if (!reaped())
      signal(shell, "SIGKILL");
  }
}
async function runShell(command, cwd, timeoutSeconds = 300, extraEnv = {}) {
  const shell = process.env.SHELL && process.env.SHELL.startsWith("/") ? process.env.SHELL : "/bin/sh";
  const started = Date.now();
  const child = spawn3(shell, ["-lc", command], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...extraEnv, CI: process.env.CI ?? "1" } });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    if (stdout.length < LIMIT * 2)
      stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    if (stderr.length < LIMIT * 2)
      stderr += chunk;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
    child.stdout.destroy();
    child.stderr.destroy();
  }, Math.max(1, timeoutSeconds) * 1000);
  const exit = await new Promise((resolve) => {
    child.on("error", () => resolve(127));
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
  clearTimeout(timer);
  return { exit: timedOut ? 124 : exit, stdout: clip(stdout), stderr: clip(stderr), timedOut, ms: Date.now() - started };
}
var MIN_COMMAND_MS = 1000;
function boundedShell(shell, remainingMs, clock = Date.now) {
  const stopped = (started, detail) => ({ exit: -1, stdout: "", stderr: `stopped: ${detail}`, timedOut: false, ms: Math.max(0, clock() - started), stopped: detail });
  return async (command, cwd, timeoutSeconds = 300, extraEnv = {}) => {
    const started = clock();
    const left = remainingMs();
    if (left < MIN_COMMAND_MS)
      return stopped(started, "the goal tick's time budget ran out before this check could start");
    const seconds = Math.min(timeoutSeconds, left / 1000);
    const result = await shell(command, cwd, seconds, extraEnv);
    return result.timedOut && seconds < timeoutSeconds ? stopped(started, `the goal tick's time budget ran out while this check was running (it had ${Math.floor(seconds)}s of its ${timeoutSeconds}s)`) : result;
  };
}
var tail = (text, lines = 12, chars = 1200) => {
  const t = text.trimEnd().split(`
`).slice(-lines).join(`
`);
  return t.length > chars ? `…${t.slice(-chars)}` : t;
};

// src/verify/evidence.ts
import { createHash as createHash5 } from "node:crypto";
import { existsSync as existsSync8, readFileSync as readFileSync8 } from "node:fs";
import { isAbsolute as isAbsolute3, join as join9, normalize as normalize2, relative as relative3 } from "node:path";
function inside3(root, path) {
  const full = normalize2(isAbsolute3(path) ? path : join9(root, path));
  const rel = relative3(root, full);
  return rel && !rel.startsWith("..") && !isAbsolute3(rel) ? full : rel === "" ? full : undefined;
}
var digestOf = (bytes) => createHash5("sha256").update(bytes).digest("hex");
var UNREADABLE = "unreadable";
function captureFileDigests(root, paths) {
  const out = {};
  for (const path of paths) {
    if (path in out)
      continue;
    const full = inside3(root, path);
    if (!full || !existsSync8(full)) {
      out[path] = UNREADABLE;
      continue;
    }
    try {
      out[path] = digestOf(readFileSync8(full));
    } catch {
      out[path] = UNREADABLE;
    }
  }
  return out;
}
var shortDigest = (digest) => digest.length === 64 ? digest.slice(0, 12) : digest;
var boundFiles = (state) => state?.evidence?.files ? Object.entries(state.evidence.files) : [];
function bindingNote(files) {
  const entries = Object.entries(files);
  return entries.length ? ` · bound sha256 ${entries.map(([path, digest]) => `${path}=${shortDigest(digest)}`).join(", ")}` : "";
}
function demotionReason(binding) {
  return `cited file ${binding.path} changed since this criterion was proven (sha256 ${shortDigest(binding.was)} → ${shortDigest(binding.now)}); the old pass no longer binds those bytes`;
}
function staleBindings(root, criteria, verifierIDs) {
  const out = [];
  for (const [id, state] of Object.entries(criteria)) {
    if (!verifierIDs.has(id))
      continue;
    if (state.status !== "pass")
      continue;
    if (state.by !== "verifier" && state.by !== "verifier-fallback")
      continue;
    for (const [path, was] of boundFiles(state)) {
      const now = captureFileDigests(root, [path])[path];
      if (now !== was)
        out.push({ criterion: id, path, was, now });
    }
  }
  return out;
}

// src/verify/pipeline.ts
async function runHostCheck(check, root, base, shell = runShell) {
  switch (check.kind) {
    case "command": {
      const runs = [];
      for (let i = 0;i < (check.runs ?? 1); i++) {
        const result = await shell(check.run, root, check.timeout ?? 300);
        runs.push(result);
        const why = failure(check, result);
        if (why)
          return { pass: false, detail: `run ${i + 1}/${check.runs ?? 1}: ${why}
${tail(result.stdout + (result.stderr ? `
[stderr]
${result.stderr}` : ""))}`, raw: runs };
      }
      const last = runs.at(-1);
      return { pass: true, detail: `exit ${last.exit} in ${(last.ms / 1000).toFixed(1)}s${(check.runs ?? 1) > 1 ? ` ×${check.runs}` : ""}`, raw: runs };
    }
    case "file": {
      const path = inside3(root, check.path);
      if (!path)
        return { pass: false, detail: `${check.path} is outside the project` };
      const exists = existsSync9(path);
      const want = check.exists !== false;
      return { pass: exists === want, detail: `${check.path} ${exists ? "exists" : "does not exist"}` };
    }
    case "contains": {
      const path = inside3(root, check.path);
      if (!path || !existsSync9(path))
        return { pass: false, detail: `${check.path} not found` };
      const text = readFileSync9(path, "utf8");
      const ok = check.text ? text.includes(check.text) : new RegExp(check.regex, "m").test(text);
      return { pass: ok, detail: ok ? `${check.path} contains the expected ${check.text ? "text" : "pattern"}` : `${check.path} lacks ${check.text ? `"${check.text}"` : `/${check.regex}/`}` };
    }
    case "absent": {
      const paths = check.paths?.length ? check.paths : ["."];
      const quoted = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
      const excludes = storeExcludePaths(root).map((rel) => quoted(`:(exclude)${rel}`)).join(" ");
      const cmd = isRepo(root) ? `git grep -n -I -E -e ${quoted(check.pattern)} -- ${paths.map(quoted).join(" ")} ${excludes}` : `grep -rnIE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=goals -e ${quoted(check.pattern)} ${paths.map(quoted).join(" ")}`;
      const result = await shell(cmd, root, 120);
      if (result.stopped)
        return { pass: false, detail: result.stopped };
      if (result.exit < 0 || result.exit > 1)
        return { pass: false, detail: `search failed (exit ${result.exit}): ${tail(result.stderr, 3)}` };
      const matches = result.stdout.trim().split(`
`).filter(Boolean);
      return { pass: matches.length === 0, detail: matches.length ? `${matches.length} match(es) remain, e.g.
${matches.slice(0, 5).join(`
`)}` : "no matches" };
    }
    case "diff": {
      const changed = changedSince(root, base).filter((f) => matchesAny(f, check.paths));
      return { pass: changed.length === 0, detail: changed.length ? `changed since start: ${changed.slice(0, 10).join(", ")}` : "unchanged since start" };
    }
    default:
      return { pass: false, detail: `${check.kind} is not a host check` };
  }
}
function failure(check, result) {
  if (result.stopped)
    return result.stopped;
  if (result.timedOut)
    return `timed out after ${check.timeout ?? 300}s`;
  const e = check.expect ?? { exit: 0 };
  if (e.exit !== undefined && result.exit !== e.exit)
    return `exit ${result.exit}, expected ${e.exit}`;
  if (e.stdout_contains && !result.stdout.includes(e.stdout_contains))
    return `output lacks "${e.stdout_contains}"`;
  if (e.stdout_regex && !new RegExp(e.stdout_regex, "m").test(result.stdout))
    return `output does not match /${e.stdout_regex}/`;
  return;
}
var collapse = (s) => s.replace(/\s+/g, " ").trim();
function decodeEntities(s) {
  return s.replace(/&#x([0-9a-fA-F]+);/g, (m, h) => {
    try {
      return String.fromCodePoint(parseInt(h, 16));
    } catch {
      return m;
    }
  }).replace(/&#(\d+);/g, (m, d) => {
    try {
      return String.fromCodePoint(Number(d));
    } catch {
      return m;
    }
  }).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function checkQuotes(root, verdict) {
  if (verdict.verdict !== "proven")
    return { ok: false, why: verdict.reason ?? verdict.verdict };
  if (!verdict.evidence.length)
    return { ok: false, why: "verifier cited no evidence" };
  for (const item of verdict.evidence) {
    const path = inside3(root, item.path);
    if (!path || !existsSync9(path))
      return { ok: false, why: `cited file ${item.path} does not exist` };
    if (!item.quote || collapse(item.quote).length < 8)
      return { ok: false, why: `quote from ${item.path} is too short to check` };
    const raw = readFileSync9(path, "utf8");
    const hit = (hay, needle) => collapse(hay).includes(collapse(needle));
    if (!hit(raw, item.quote) && !hit(decodeEntities(raw), decodeEntities(item.quote)))
      return { ok: false, why: `quoted text not found in ${item.path} (raw or entity-decoded)` };
  }
  return { ok: true };
}
async function verifyClaim(contract, state, deps) {
  const { root } = deps;
  const integrity = [];
  const lock = await checkLock(deps.contractText, state.lock, deps.loadCore);
  if (!lock.ok)
    integrity.push("goal.yaml changed since the run started: the contract is sha256-locked for this run. The owner re-locks an amended contract with /goal amend confirm (audit-trailed, generation-bound) or aborts and starts fresh; a worker must never edit .opencode/goals/.");
  if (contract.protect.length) {
    const blessed = (f) => !!state.blessed?.some((b) => b.path === f && worktreeBlob(root, f) === b.blob);
    const touched = changedSince(root, state.base.commit).filter((f) => matchesAny(f, contract.protect) && !blessed(f));
    if (touched.length)
      integrity.push(`protected paths were modified: ${touched.slice(0, 10).join(", ")}. Restore them; do not change the oracle to make it pass.`);
  }
  const results = [];
  const verifierIDs = new Set(contract.criteria.filter((c) => c.check.kind === "verifier").map((c) => c.id));
  const demotions = staleBindings(root, state.criteria, verifierIDs);
  for (const binding of demotions) {
    const prior = state.criteria[binding.criterion];
    if (!prior)
      continue;
    state.criteria[binding.criterion] = {
      ...prior,
      status: "stale",
      at: Date.now(),
      detail: demotionReason(binding).slice(0, 600)
    };
  }
  const ownerFinal = (id) => state.criteria[id]?.status === "pass" && state.criteria[id]?.by === "human";
  const checkable = [...contract.criteria, ...contract.invariants].filter((c) => isHostCheck(c.check));
  for (const [index, c] of checkable.entries()) {
    if (ownerFinal(c.id)) {
      results.push({ id: c.id, pass: true, by: "human", detail: "approved by the owner (final)" });
      continue;
    }
    state.activity = { kind: "verifying", since: state.activity?.since ?? Date.now(), detail: `check ${c.id} · ${index + 1}/${checkable.length}` };
    deps.onProgress?.(state.activity);
    const r = await runHostCheck(c.check, root, state.base.commit, deps.shell);
    results.push({ id: c.id, pass: r.pass, by: "host", detail: r.detail, raw: r.raw });
  }
  const semantic = contract.criteria.filter((c) => c.check.kind === "verifier");
  const strictExtra = contract.verification.mode === "strict" ? contract.criteria.filter((c) => isHostCheck(c.check) && results.find((r) => r.id === c.id)?.pass) : [];
  const toVerify = (contract.verification.mode === "host" ? [] : [...semantic, ...strictExtra]).filter((c) => !ownerFinal(c.id));
  for (const c of [...semantic, ...strictExtra]) {
    if (ownerFinal(c.id) && !results.some((r) => r.id === c.id))
      results.push({ id: c.id, pass: true, by: "human", detail: "approved by the owner (final)" });
  }
  if (toVerify.length) {
    if (!deps.verifier) {
      for (const c of toVerify)
        results.push({ id: c.id, pass: false, by: "verifier", detail: "verifier unavailable; failing closed" });
    } else {
      const run = await deps.verifier({ contract, state, criteria: toVerify, host: results }).catch((error) => ({ verdicts: [], by: "verifier", error: String(error) }));
      for (const c of toVerify) {
        const v = run.verdicts.find((x) => x.id === c.id);
        const checked = v ? checkQuotes(root, v) : { ok: false, why: run.error ? `verifier failed: ${run.error}` : "verifier returned no verdict" };
        const prior = results.findIndex((r) => r.id === c.id);
        const by = run.by === "verifier-fallback" ? "verifier-fallback" : "verifier";
        const evidence = checked.ok && v ? { files: captureFileDigests(root, v.evidence.map((e) => e.path)), at: Date.now() } : undefined;
        const entry = {
          id: c.id,
          pass: checked.ok,
          by,
          detail: checked.ok ? `proven with ${v.evidence.length} quote(s)${run.by === "verifier-fallback" ? " (parsed fallback verdict)" : ""}${bindingNote(evidence.files)}` : checked.why ?? "not proven",
          ...evidence ? { evidence } : {},
          raw: v
        };
        if (prior >= 0) {
          const hostSide = results[prior];
          if (v && (v.verdict === "not_proven" || v.verdict === "contradicted")) {
            results[prior] = {
              id: c.id,
              pass: false,
              by: "disputed",
              detail: `host passed but the verifier says ${v.verdict}${v.reason ? `: ${v.reason}` : ""}`,
              dispute: { host: hostSide.detail, verifier: entry.detail, verdict: v.verdict, ...v.reason ? { reason: v.reason } : {} },
              raw: v
            };
            continue;
          }
          if (!checked.ok)
            results[prior] = { ...entry, detail: `host passed but verifier disagrees: ${entry.detail}` };
        } else
          results.push(entry);
      }
    }
  }
  const needsHuman = contract.criteria.filter((c) => c.check.kind === "human" && !(state.criteria[c.id]?.status === "pass" && state.criteria[c.id]?.by === "human")).map((c) => c.id);
  for (const c of contract.criteria.filter((c) => c.check.kind === "human")) {
    const s = state.criteria[c.id];
    results.push({ id: c.id, pass: s?.status === "pass" && s.by === "human", by: "human", detail: s?.status === "pass" ? "approved by the owner" : "awaiting owner sign-off" });
  }
  const required = new Set([...contract.criteria.filter((c) => c.essential).map((c) => c.id), ...contract.invariants.map((c) => c.id)]);
  const failed = results.filter((r) => required.has(r.id) && !r.pass && r.by !== "human");
  const disputed = results.filter((r) => r.by === "disputed" && required.has(r.id)).map((r) => r.id);
  const reProven = new Set(results.filter((r) => r.pass).map((r) => r.id));
  const staleOpen = demotions.filter((d) => !reProven.has(d.criterion));
  const passed = integrity.length === 0 && failed.length === 0 && needsHuman.filter((id) => required.has(id)).length === 0 && disputed.length === 0 && staleOpen.length === 0;
  const lines = [];
  for (const line of deps.environment ?? [])
    lines.push(line);
  for (const i of integrity)
    lines.push(`INTEGRITY: ${i}`);
  for (const r of results) {
    if (r.by !== "disputed" || !r.dispute)
      continue;
    const c = [...contract.criteria, ...contract.invariants].find((x) => x.id === r.id);
    const host = r.dispute.host.replace(/\n/g, `
      `);
    const verifier = r.dispute.verifier.replace(/\n/g, `
      `);
    lines.push(`${r.id} DISPUTED ${required.has(r.id) ? "" : "(optional) "}[host × verifier] ${c?.statement ?? ""}
    host passed: ${host}
    verifier said ${r.dispute.verdict}${r.dispute.reason ? `: ${r.dispute.reason}` : ""}: ${verifier}`);
  }
  const named = new Set;
  for (const binding of staleOpen) {
    if (named.has(binding.criterion))
      continue;
    named.add(binding.criterion);
    const c = [...contract.criteria, ...contract.invariants].find((x) => x.id === binding.criterion);
    lines.push(`${binding.criterion} STALE ${required.has(binding.criterion) ? "" : "(optional) "}[verifier] ${c?.statement ?? ""}
    ${demotionReason(binding)}. Re-prove it against the current bytes.`);
  }
  for (const r of results) {
    if (r.pass || r.by === "disputed")
      continue;
    const c = [...contract.criteria, ...contract.invariants].find((x) => x.id === r.id);
    lines.push(`${r.id} ${required.has(r.id) ? "FAILED" : "not met (optional)"} [${r.by}] ${c?.statement ?? ""}
    ${r.detail.replace(/\n/g, `
    `)}`);
  }
  if (!lines.length)
    lines.push("All required criteria passed.");
  return { passed, needsHuman, results, integrity, lines, demotions, disputed, ...lock.skew ? { lockSkew: lock.skew } : {} };
}

// src/engine/store-migration.ts
import { createHash as createHash6 } from "node:crypto";
import { cpSync, existsSync as existsSync10, mkdirSync as mkdirSync3, readdirSync as readdirSync5, readFileSync as readFileSync10, rmSync, statSync as statSync3 } from "node:fs";
import { dirname as dirname5, join as join10 } from "node:path";
class StoreMigrationError extends Error {
}
var sha2562 = (text) => createHash6("sha256").update(text).digest("hex");
function walkGoalDir(dir) {
  const entries = [];
  const symlinks = [];
  const visit = (abs, rel) => {
    for (const entry of readdirSync5(abs, { withFileTypes: true })) {
      const childAbs = join10(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        symlinks.push(childRel);
        continue;
      }
      if (entry.isDirectory()) {
        visit(childAbs, childRel);
        continue;
      }
      if (!entry.isFile())
        continue;
      const bytes = statSync3(childAbs).size;
      entries.push({ rel: childRel, bytes, sha256: sha2562(readFileSync10(childAbs)) });
    }
  };
  visit(dir, "");
  entries.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  const digest = sha2562(entries.map((e) => `${e.rel}\x00${e.bytes}\x00${e.sha256}
`).join(""));
  return { files: entries.length, bytes: entries.reduce((sum, e) => sum + e.bytes, 0), digest, symlinks };
}
var overlaps = (a, b) => insideRel(a, b) || insideRel(b, a);
function assertDisjoint(source, target) {
  if (source.goalsRel === target.goalsRel && source.archiveRel === target.archiveRel)
    throw new StoreMigrationError(`the source and target store are the same (${source.goalsRel}); nothing to migrate`);
  const pairs = [
    [source.goalsRel, target.goalsRel],
    [source.goalsRel, target.archiveRel],
    [source.archiveRel, target.goalsRel],
    [source.archiveRel, target.archiveRel]
  ];
  for (const [a, b] of pairs)
    if (overlaps(a, b))
      throw new StoreMigrationError(`${a} and ${b} overlap; a migration must move between disjoint stores`);
}
function planStoreMigration(store, target) {
  assertDisjoint(store.roots, target);
  const goals = [];
  const conflicts = [];
  const warnings = [];
  for (const archived of [false, true]) {
    const slugs = archived ? store.archivedSlugs() : store.slugs();
    for (const slug of slugs) {
      const from = archived ? store.archivedPath(slug) : store.dir(slug);
      const to = archived ? join10(target.archive, slug) : join10(target.goals, slug);
      const walk = walkGoalDir(from);
      if (walk.symlinks.length)
        warnings.push(`${archived ? "archive" : "live"}:${slug} contains ${walk.symlinks.length} symlink(s) (${walk.symlinks.slice(0, 3).join(", ")}); the move must rename the folder rather than copy through them`);
      const run = archived ? store.readRun(slug, { archived: true }) : store.readRun(slug);
      const hasRunFile = existsSync10(join10(from, "run.json"));
      const status = run?.status ?? (hasRunFile ? "unknown" : "draft");
      const entry = {
        slug,
        archived,
        status,
        ...run ? { runId: run.runId, lock: run.lock } : {},
        files: walk.files,
        bytes: walk.bytes,
        digest: walk.digest,
        from,
        to,
        migratable: true
      };
      if (hasRunFile && !run) {
        entry.migratable = false;
        entry.reason = "run.json is unreadable; preserve it and inspect before moving";
      } else if (run && !isTerminal(run.status)) {
        entry.migratable = false;
        entry.reason = `run is ${run.status}; finish, stop or abort it before moving its history`;
      }
      if (existsSync10(to)) {
        const existing = walkGoalDir(to);
        entry.migratable = false;
        const reason = existing.digest === walk.digest ? "already present at the target with identical bytes; nothing to move" : "the target already holds this slug with different bytes";
        entry.reason = reason;
        conflicts.push({ slug, archived, reason });
      }
      goals.push(entry);
    }
  }
  return {
    schemaVersion: 1,
    dryRun: true,
    writes: 0,
    source: { layout: store.roots.layout, goals: store.roots.goalsRel, archive: store.roots.archiveRel },
    target: { layout: target.layout, goals: target.goalsRel, archive: target.archiveRel },
    goals,
    conflicts,
    warnings,
    totals: { goals: goals.length, bytes: goals.reduce((sum, g) => sum + g.bytes, 0), migratable: goals.filter((g) => g.migratable).length }
  };
}
function executeStoreMigration(store, target, options = {}) {
  if (options.confirm !== true)
    throw new StoreMigrationError("a move requires explicit confirmation ({ confirm: true }); run the dry run first");
  const plan = planStoreMigration(store, target);
  const moved = [];
  const skipped = plan.goals.filter((goal) => !goal.migratable).map((goal) => ({ slug: goal.slug, archived: goal.archived, reason: goal.reason ?? "not migratable" }));
  for (const goal of plan.goals.filter((entry) => entry.migratable)) {
    mkdirSync3(dirname5(goal.to), { recursive: true });
    cpSync(goal.from, goal.to, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true });
    const copied = walkGoalDir(goal.to);
    if (copied.digest !== goal.digest || copied.files !== goal.files) {
      rmSync(goal.to, { recursive: true, force: true });
      throw new StoreMigrationError(`the move of ${goal.slug} did not preserve bytes (${copied.digest} vs ${goal.digest}); the target copy was removed and the source is untouched`);
    }
    moved.push({ slug: goal.slug, archived: goal.archived, from: goal.from, to: goal.to, files: copied.files, bytes: copied.bytes, digest: copied.digest });
  }
  return {
    schemaVersion: 1,
    dryRun: false,
    writes: moved.length,
    source: plan.source,
    target: plan.target,
    moved,
    skipped,
    legacyRetained: true
  };
}

// src/engine/start.ts
import { mkdirSync as mkdirSync4, realpathSync as realpathSync4, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname7, join as join13, resolve as resolve4 } from "node:path";

// src/util/ids.ts
var CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
var lastTimestamp = 0;
var counter = 0;
function ascendingId(prefix, timestamp = Date.now()) {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter++;
  const value = BigInt(timestamp) * 0x1000n + BigInt(counter);
  const time = Array.from({ length: 6 }, (_, i) => Number(value >> BigInt(40 - 8 * i) & 0xffn).toString(16).padStart(2, "0")).join("");
  const bytes = crypto.getRandomValues(new Uint8Array(14));
  return `${prefix}_${time}${Array.from(bytes, (b) => CHARS[b % 62]).join("")}`;
}
var runId = () => ascendingId("run").slice(4, 16);

// src/engine/similarity.ts
var STOP2 = new Set([
  "the",
  "a",
  "an",
  "to",
  "for",
  "of",
  "and",
  "or",
  "in",
  "on",
  "at",
  "is",
  "are",
  "be",
  "it",
  "its",
  "this",
  "that",
  "with",
  "as",
  "by",
  "from",
  "you",
  "we",
  "our",
  "your",
  "make",
  "get",
  "set",
  "up"
]);
function tokenize(text) {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2 && !STOP2.has(t));
}
function similarity(a, b) {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (!A.size || !B.size)
    return 0;
  let shared = 0;
  for (const t of A)
    if (B.has(t))
      shared += 1;
  return shared / (A.size + B.size - shared);
}

// src/engine/kickoff-triage.ts
var DEFAULT_OVERLAP = 0.6;
var ACTIVE2 = new Set(["running", "waiting", "verifying"]);
var TERMINAL2 = new Set(["complete", "failed", "aborted", "superseded"]);
function describeTriageTarget(target) {
  const run = target.runId ? `run ${target.runId}` : "no run yet";
  const lock = target.lock ? `lock ${target.lock}` : "no lock";
  return `"${target.slug}" (${run}, ${lock}, status ${target.status})`;
}
function targetOf(goal) {
  return {
    slug: goal.slug,
    status: goal.status,
    ...goal.runId ? { runId: goal.runId } : {},
    ...goal.lock ? { lock: goal.lock } : {}
  };
}
function overlapScore(candidate, goal) {
  const intent = similarity(candidate.intent, goal.intent ?? "");
  const outcome = similarity(candidate.outcome, goal.outcome ?? "");
  const byContract = Math.max(intent, outcome);
  if (byContract > 0)
    return byContract;
  if (!goal.intent && !goal.outcome)
    return similarity(candidate.title, goal.title);
  return 0;
}
function invalid(goal) {
  return goal.valid === false || Array.isArray(goal.issues) && goal.issues.length > 0;
}
function overlapping(candidate, goals, threshold) {
  const candidateSlug = candidate.slug?.trim().toLowerCase();
  const superseded = candidate.supersedes?.split("@")[0]?.trim().toLowerCase();
  return goals.filter((goal) => !goal.archived).filter((goal) => ![candidateSlug, superseded].includes(goal.slug.trim().toLowerCase())).map((goal) => ({ goal, score: overlapScore(candidate, goal) })).filter((match) => match.score >= threshold).sort((a, b) => b.score - a.score || a.goal.slug.localeCompare(b.goal.slug));
}
function triageKickoff(candidate, goals, options = {}) {
  const threshold = options.threshold ?? DEFAULT_OVERLAP;
  const matches = overlapping(candidate, goals, threshold).filter((match) => options.includeDrafts !== false || match.goal.status !== "draft");
  const blocking = matches.filter((match) => !TERMINAL2.has(match.goal.status));
  const terminal = matches.filter((match) => TERMINAL2.has(match.goal.status));
  const reasonForHistory = terminal.length ? ` ${terminal.length === 1 ? "One finished generation" : `${terminal.length} finished generations`} (${terminal.map((m) => `"${m.goal.slug}"`).join(", ")}) overlap${terminal.length === 1 ? "s" : ""}, but finished work does not block a new attempt.` : "";
  if (!blocking.length)
    return {
      decision: "new",
      targets: [],
      reason: `No existing goal in this project overlaps this work; it is not a duplicate.${reasonForHistory}`
    };
  const targets = blocking.map((match) => targetOf(match.goal));
  if (targets.length > 1)
    return {
      decision: "consolidate",
      target: targets[0],
      targets,
      reason: `More than one existing goal covers this work: ${targets.map(describeTriageTarget).join("; ")}. Consolidate them before creating another goal.`
    };
  const goal = blocking[0].goal;
  const target = targets[0];
  if (invalid(goal))
    return {
      decision: "repair",
      target,
      targets,
      reason: `Existing goal ${describeTriageTarget(target)} covers this work but needs repair (${goal.issues?.join("; ") || "its contract or run is invalid"}); repair it instead of creating a duplicate.`
    };
  if (ACTIVE2.has(goal.status))
    return {
      decision: "continue",
      target,
      targets,
      reason: `Existing goal ${describeTriageTarget(target)} is already running this work; continue it instead of creating a duplicate.`
    };
  if (goal.status === "draft")
    return {
      decision: "continue",
      target,
      targets,
      reason: `Existing draft ${describeTriageTarget(target)} already covers this work; review and launch it instead of writing a duplicate.`
    };
  return {
    decision: "repair",
    target,
    targets,
    reason: `Existing goal ${describeTriageTarget(target)} covers this work but its run is ${goal.status}; repair or resume it instead of creating a duplicate.`
  };
}

// src/engine/interview.ts
function targetOfGoal(goal) {
  if (!goal)
    return;
  return {
    slug: goal.slug,
    status: goal.status,
    ...goal.runId ? { runId: goal.runId } : {},
    ...goal.lock ? { lock: goal.lock } : {}
  };
}
var describe = (target) => describeTriageTarget(target);
function decideInterviewMode(input) {
  const triage = input.triage;
  const named = targetOfGoal(input.goal);
  const triageTargets = triage && triage.decision !== "new" ? triage.targets : [];
  const target = named ?? triageTargets[0];
  if (input.requested === "optimize") {
    if (!target)
      return {
        mode: "optimize",
        allowed: false,
        targets: [],
        reason: "There is no existing goal to optimize. Optimizing changes an existing goal by staging an amendment on its own run; it never writes a second goal. Name the goal to change, or write a new goal."
      };
    return {
      mode: "optimize",
      allowed: true,
      target,
      targets: triageTargets.length ? triageTargets : [target],
      reason: triageTargets.length > 1 ? `More than one existing goal covers this work (${triageTargets.map(describe).join("; ")}). Consolidate them by choosing one target and staging the amendment on its exact run/lock; never write another goal.` : `Change ${describe(target)} by staging an amendment on its exact run/lock; the owner accepts and goal.yaml stays unchanged until then.`
    };
  }
  if (input.requested === "continue") {
    if (!target)
      return {
        mode: "continue",
        allowed: false,
        targets: [],
        reason: "There is no existing goal to continue. Name the goal to resume, or write a new goal."
      };
    return {
      mode: "continue",
      allowed: true,
      target,
      targets: [target],
      reason: `Continue ${describe(target)} in its own run. A second goal for the same work is not created.`
    };
  }
  if (!triage) {
    if (named)
      return {
        mode: "continue",
        allowed: true,
        target: named,
        targets: [named],
        reason: `The owner named existing goal ${describe(named)}; continue it instead of writing a second goal.`
      };
    return { mode: "new", allowed: true, targets: [], reason: "No existing goal was considered; this is a new goal." };
  }
  if (triage.decision === "new") {
    if (input.requested !== "new" && named)
      return {
        mode: "continue",
        allowed: true,
        target: named,
        targets: [named],
        reason: `The owner named existing goal ${describe(named)}; continue it instead of writing a second goal.`
      };
    return { mode: "new", allowed: true, targets: [], reason: triage.reason };
  }
  const mode = triage.decision === "consolidate" ? "optimize" : "continue";
  return {
    mode,
    allowed: input.requested !== "new",
    target: triageTargets[0],
    targets: triageTargets,
    reason: input.requested === "new" ? `This is not new work. ${triage.reason} The shared interview resolves it to mode ${mode}; a parallel goal for the same work is refused.` : triage.reason
  };
}

// src/engine/kickoff-admission.ts
function kickoffTriage(summaries, slug, contract, options = {}) {
  const goals = summaries.map((g) => ({
    slug: g.slug,
    title: g.title,
    status: g.status,
    ...g.intent ? { intent: g.intent } : {},
    ...g.outcome ? { outcome: g.outcome } : {},
    ...g.runId ? { runId: g.runId } : {},
    ...g.lock ? { lock: g.lock } : {},
    ...g.sessionID ? { sessionID: g.sessionID } : {},
    ...g.archived ? { archived: true } : {},
    ...g.valid === false ? { valid: false } : {},
    ...g.issues ? { issues: g.issues } : {}
  }));
  return triageKickoff({ slug, title: contract.title, intent: contract.intent.verbatim, outcome: contract.outcome, ...contract.supersedes ? { supersedes: contract.supersedes } : {} }, goals, options);
}
function triageRefusal(assessment) {
  const mode = decideInterviewMode({ triage: assessment, requested: "new" });
  return `Launch refused (kickoff triage: ${assessment.decision}). ${assessment.reason} The shared interview resolves this as mode ${mode.mode}; a parallel goal for the same work is refused. No new run was created.`;
}

// src/engine/inventory.ts
import { existsSync as existsSync11, readFileSync as readFileSync11, statSync as statSync4 } from "node:fs";
import { join as join12 } from "node:path";

// src/engine/registry.ts
import { homedir as homedir2, tmpdir } from "node:os";
import { dirname as dirname6, join as join11 } from "node:path";
var byPriorityThenRecency = (a, b) => {
  const wa = a.priority === "high" ? 3 : a.priority === "medium" ? 2 : a.priority === "low" ? 1 : 0;
  const wb = b.priority === "high" ? 3 : b.priority === "medium" ? 2 : b.priority === "low" ? 1 : 0;
  return wb - wa || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
};
var DEFAULT_REGISTRY_PATH = join11(homedir2(), ".local", "share", "opencode", "goal-registry.json");

// src/engine/launches.ts
function launchView(p) {
  return {
    decisionId: p.id,
    slug: p.slug,
    sessionID: p.sessionID,
    lock: p.lock,
    fresh: p.fresh,
    status: p.status,
    expiresAt: p.expiresAt,
    ...p.result ? { result: p.result } : {},
    ...p.activity ? { activity: p.activity } : {},
    updatedAt: p.updatedAt ?? p.createdAt
  };
}

// src/engine/inventory.ts
var readableRun = (value) => !!value && typeof value.slug === "string" && typeof value.runId === "string" && typeof value.lock === "string" && typeof value.sessionID === "string" && typeof value.status === "string" && !!value.criteria && typeof value.criteria === "object" && !Array.isArray(value.criteria) && !!value.steps && typeof value.steps === "object";
function preferredRun(disk, memory) {
  if (!disk)
    return memory;
  if (!memory)
    return disk;
  if (disk.runId === memory.runId && disk.lock === memory.lock) {
    return Number(disk.updatedAt ?? 0) > Number(memory.updatedAt ?? 0) ? disk : memory;
  }
  if (!isTerminal(memory.status) && isTerminal(disk.status))
    return memory;
  return disk;
}
function projectInventory(store, live = [], options = {}) {
  const liveBySlug = new Map([...live].filter(readableRun).map((s) => [s.slug, s]));
  const rows = [];
  for (const archived of [false, true]) {
    for (const slug of archived ? store.archivedSlugs() : store.slugs()) {
      const dir = archived ? store.archivedPath(slug) : store.dir(slug);
      const issues = [];
      let read = undefined;
      try {
        read = store.readContract(slug, { archived });
      } catch {
        issues.push("Contract could not be read");
      }
      for (const i of read?.issues ?? [])
        if (i.level === "error")
          issues.push(`${i.path}: ${i.message}`);
      const saved = !archived ? preferredRun(store.readRun(slug), liveBySlug.get(slug)) : store.readRun(slug, { archived: true });
      const run = readableRun(saved) ? saved : undefined;
      if (existsSync11(join12(dir, "run.json")) && !run)
        issues.push("Run state is unreadable; status/progress/session cannot be inferred");
      let contract = read?.contract;
      if (run && read?.lock !== run.lock) {
        contract = undefined;
        for (const name of [`contract-${run.lock}.yaml`, "contract.yaml"]) {
          try {
            const locked = parseContract2(readFileSync11(join12(dir, "evidence", run.runId, name), "utf8"), { slug });
            if (locked.contract && locked.lock === run.lock) {
              contract = locked.contract;
              break;
            }
          } catch {}
        }
        issues.push("Disk contract differs from the locked generation");
      }
      const states = run ? Object.values(run.criteria).filter((c) => c && typeof c === "object") : [];
      const status = run?.status ?? (existsSync11(join12(dir, "run.json")) ? "unknown" : "draft");
      const terminal = run ? isTerminal(run.status) : false;
      let updatedAt = run?.updatedAt ?? 0;
      if (!run)
        try {
          updatedAt = statSync4(join12(dir, "goal.yaml")).mtimeMs;
        } catch {}
      const key = `${archived ? "archive" : "live"}:${slug}:${run?.runId ?? read?.lock ?? "invalid"}`;
      const launch = !archived ? options.launches?.filter((p) => p.slug === slug).sort((a, b) => Number(b.status === "executing") - Number(a.status === "executing") || b.createdAt - a.createdAt)[0] : undefined;
      rows.push({
        key,
        slug,
        title: run?.title ?? contract?.title ?? slug,
        status,
        archived,
        terminal,
        attachable: !archived && !!run && !terminal && !isActive(run.status),
        valid: !!contract && !issues.length,
        updatedAt,
        proven: states.filter((c) => c.status === "pass").length,
        total: run ? states.length : contract ? contract.criteria.length + contract.invariants.length : 0,
        ...run ? { sessionID: run.sessionID, runId: run.runId, lock: run.lock, turn: run.turn, ...run.progress ? { progress: { ...run.progress } } : {} } : read?.lock ? { lock: read.lock } : {},
        ...run?.handoff ? { handoff: { ...run.handoff } } : {},
        ...launch ? { launch: launchView(launch) } : {},
        ...run?.priority ?? contract?.priority ? { priority: run?.priority ?? contract?.priority } : {},
        ...contract ? { intent: contract.intent.verbatim, outcome: contract.outcome, meta: contract.meta, ...contract.supersedes ? { supersedes: contract.supersedes } : {}, ...contract.execution.agent ? { configuredAgent: contract.execution.agent } : {}, steps: contract.plan.map((s) => ({ id: s.id, title: s.title, status: run?.steps[s.id] ?? "pending" })) } : {},
        sessionState: run || existsSync11(join12(dir, "run.json")) ? "unknown" : "unassigned",
        ...issues.length ? { issues } : {},
        ...options.detailsForKey === key && contract ? { details: { criteria: [...contract.criteria.map((c) => ({ ...c, invariant: false })), ...contract.invariants.map((c) => ({ ...c, invariant: true }))].map((c) => {
          const state = run?.criteria[c.id];
          return { id: c.id, statement: c.statement, essential: c.essential, invariant: c.invariant, kind: c.check.kind, status: state?.status ?? "unknown", ...state?.by ? { by: state.by } : {}, ...state?.detail ? { detail: state.detail } : {} };
        }), constraints: contract.constraints, nonGoals: contract.non_goals } } : {}
      });
    }
  }
  return rows.sort(byPriorityThenRecency);
}

// src/engine/locked-contract.ts
function loadContract(store, cache, slug) {
  const read = store.readContract(slug);
  if (!read)
    return { error: `no goal named "${slug}" (expected ${store.roots.goalsRel}/${slug}/goal.yaml)` };
  if (!read.contract)
    return { error: `goal.yaml for "${slug}" is invalid:
${formatIssues2(read.issues)}` };
  const value = { contract: read.contract, lock: read.lock, text: read.text };
  cache.set(slug, value);
  return value;
}

// src/engine/start.ts
var SLUG_SHAPE = /^[a-z0-9][a-z0-9-]*$/;
var canonical2 = (p) => {
  try {
    return realpathSync4(p);
  } catch {
    return p;
  }
};
var unrunnableSignature = (result) => {
  const last = Array.isArray(result.raw) ? result.raw.at(-1) : undefined;
  const unrunnable = Number(last?.exit) === 126 || Number(last?.exit) === 127 || /\b(zsh|bash|sh|dash):(\d+:)?\s.*(permission denied|command not found|no such file or directory)/i.test(String(last?.stderr ?? ""));
  return { unrunnable, exit: last?.exit, stderr: String(last?.stderr ?? "") };
};
async function admitStart(ports, request) {
  const { slug, sessionID, store, runs } = { ...request, store: ports.store, runs: ports.runs };
  const refuse = (code, reason, supersedeAck) => ({ ok: false, code, reason, ...supersedeAck ? { supersedeAck } : {} });
  if (!SLUG_SHAPE.test(slug))
    return refuse("E_SLUG", `Refused: "${slug}" is not a goal id. Use lower-case letters, digits and dashes, starting with a letter or a digit.`);
  const current = runs.get(sessionID);
  if (current && !isTerminal(current.status))
    return refuse("E_SESSION_BUSY", current.slug === slug ? `Launch refused: the existing run ${current.runId} for "${current.slug}" is ${current.status}; no new run was started and the existing run is unchanged. Continue or manage that goal in the Composer; do not abort it just to retry launch.` : `Launch refused: this session owns "${current.slug}" (${current.status}); that run is unchanged. Manage it or request a fresh-session launch for "${slug}" rather than aborting a working goal.`);
  const live = (slug) => {
    for (const run of runs.values())
      if (run.slug === slug && !isTerminal(run.status))
        return run;
    const disk = store.readRun(slug);
    return disk && !isTerminal(disk.status) ? disk : undefined;
  };
  for (const other of store.slugs()) {
    const onDisk = store.readRun(other);
    if (onDisk && !isTerminal(onDisk.status) && onDisk.sessionID === sessionID && onDisk !== current)
      return refuse("E_SESSION_BUSY", `Launch refused: this session already owns "${onDisk.slug}" (${onDisk.status}), a run started outside this engine; no new run was started and that run is unchanged.`);
  }
  const elsewhere = live(slug);
  if (elsewhere && elsewhere.sessionID !== sessionID)
    return refuse("E_GOAL_LIVE", `Refused: goal "${slug}" is already ${elsewhere.status} in another session (${elsewhere.sessionID}).`);
  const loaded = loadContract(store, ports.cache, slug);
  if ("error" in loaded)
    return refuse("E_CONTRACT", loaded.error);
  const { contract, lock, text } = loaded;
  if (request.expectedLock && lock !== request.expectedLock)
    return refuse("E_LOCK", "Refused: contract changed after launch review; review the new locked bytes before starting.");
  const assessment = kickoffTriage(projectInventory(store, runs.values(), ports.launches ? { launches: ports.launches() } : {}), slug, contract, { includeDrafts: false });
  store.ledger(slug, { type: "kickoff-triage", surface: `start:${request.source}`, decision: assessment.decision, mode: decideInterviewMode({ triage: assessment }).mode, sessionID, ...assessment.targets.length ? { targets: assessment.targets } : {} });
  if (assessment.decision !== "new")
    return refuse("E_TRIAGE", triageRefusal(assessment));
  for (const need of missingCapabilities(request.adapter, contract)) {
    store.ledger(slug, { type: "capability-unsupported", lock, harness: request.adapter.identity().name, capability: need.capability, neededBy: need.neededBy, remedy: need.remedy });
    return refuse("E_CAPABILITY", unsupportedCapability(request.adapter, need));
  }
  let supersession;
  if (contract.supersedes) {
    const [oldSlug, lockPrefix] = contract.supersedes.split("@");
    const predecessorRun = store.readRun(oldSlug);
    const predecessorArchived = !predecessorRun && store.archivedSlugs().includes(oldSlug);
    if (!predecessorRun && !predecessorArchived)
      return refuse("E_SUPERSEDES", `Refused: supersedes points at "${oldSlug}", but no such goal exists here (live or archived).`);
    const predecessorLock = predecessorRun?.lock ?? "";
    if (predecessorRun && !predecessorLock.startsWith(lockPrefix))
      return refuse("E_SUPERSEDES", `Refused: supersedes references ${oldSlug}@${lockPrefix}, but its run lock is ${predecessorLock.slice(0, 12)}… — the predecessor changed since the pointer was written; update the pointer.`);
    if (predecessorRun && !isTerminal(predecessorRun.status) && !request.acknowledgeSupersede)
      return refuse("E_SUPERSEDES", `Refused: "${oldSlug}" is still ${predecessorRun.status}. Superseding a live predecessor forks the audit trail — abort it first, or start with /goal start ${slug} acknowledge-supersede to record your explicit acknowledgment.`, { predecessor: oldSlug, status: predecessorRun.status });
    supersession = { oldSlug, lockPrefix, predecessorRun };
  }
  const commandChecks = [...contract.criteria, ...contract.invariants].filter((c) => c.check.kind === "command");
  const workspace = contract.workspace?.trim();
  const exec = workspace && workspace !== "." ? resolve4(ports.root, workspace) : ports.root;
  if (exec !== ports.root && canonical2(topLevel(exec) ?? "") !== canonical2(exec))
    return refuse("E_WORKSPACE", `Refused to start "${slug}": workspace "${contract.workspace}" is not a git work-tree root inside the project. Use a linked worktree (e.g. .worktrees/<slug>) or omit workspace. Fix the contract and /goal start again.`);
  const rehearsal = [];
  const shell = request.shell ?? runShell;
  request.onProgress?.({ phase: "rehearsal", since: request.now?.() ?? Date.now(), detail: `Rehearsing ${commandChecks.length} command checks before run creation.`, completed: 0, total: commandChecks.length });
  for (const c of commandChecks) {
    const started = request.now?.() ?? Date.now();
    request.onProgress?.({ phase: "check", since: started, detail: `Rehearsing ${c.id} (${rehearsal.length + 1}/${commandChecks.length}); no run yet.`, checkId: c.id, completed: rehearsal.length, total: commandChecks.length });
    const result = await runHostCheck(c.check, exec, headCommit(exec), shell);
    if (request.interrupted?.())
      return refuse("E_INTERRUPTED", "Launch admission interrupted by host reload; no run created. Inspect the receipt and prepare a new review.");
    const signature = unrunnableSignature(result);
    rehearsal.push({ id: c.id, pass: result.pass, unrunnable: signature.unrunnable, ms: (request.now?.() ?? Date.now()) - started, detail: result.detail.slice(0, 400) });
    request.onProgress?.({ phase: "rehearsal", since: request.now?.() ?? Date.now(), detail: `Rehearsed ${c.id}: ${signature.unrunnable ? "unrunnable" : result.pass ? "pass" : "red baseline"} (${rehearsal.length}/${commandChecks.length}).`, completed: rehearsal.length, total: commandChecks.length });
    if (signature.unrunnable) {
      store.ledger(slug, { type: "rehearsal-refused", id: c.id, exit: signature.exit, detail: result.detail.split(`
`).slice(0, 3).join(" | ").slice(0, 300) });
      const diagnostic = signature.stderr.split(`
`).find((l) => /permission denied|command not found|no such file/i.test(l)) ?? `exit ${signature.exit}`;
      return refuse("E_REHEARSAL", `Refused to start "${slug}": the check command for ${c.id} cannot run — ${diagnostic.trim()}. Command checks must be runnable from the project root; keep each on ONE line (YAML folded scalars keep newlines before indented lines) and rehearse the stored command. Fix goal.yaml and /goal start again.`);
    }
  }
  const startFingerprint = await fingerprint(exec);
  if (request.interrupted?.())
    return refuse("E_INTERRUPTED", "Launch admission interrupted by host reload; no run created. Inspect the receipt and prepare a new review.");
  if (request.expectedLock) {
    const again = loadContract(store, ports.cache, slug);
    if ("error" in again || again.lock !== request.expectedLock)
      return refuse("E_LOCK", "Refused: contract changed during launch rehearsal; no run created. Prepare a new review.");
  }
  const state = initialRun(contract, { sessionID, runId: runId(), lock, commit: headCommit(exec), harness: request.adapter.identity() });
  state.fingerprint = startFingerprint;
  if (supersession) {
    const { oldSlug, lockPrefix, predecessorRun } = supersession;
    const changed = (what) => refuse("E_SUPERSEDES", `Refused: "${oldSlug}", which this goal supersedes, ${what} while the start was rehearsed; nothing was superseded and no run was created. Inspect "${oldSlug}" and /goal start ${slug} again.`);
    const now = store.readRun(oldSlug);
    if (predecessorRun) {
      if (!now)
        return changed(store.archivedSlugs().includes(oldSlug) ? "was archived" : "disappeared");
      if (now.runId !== predecessorRun.runId)
        return changed(`was restarted (run ${now.runId})`);
      if (!now.lock.startsWith(lockPrefix))
        return changed("was amended");
      if (isTerminal(predecessorRun.status) && !isTerminal(now.status))
        return changed(`is ${now.status} again`);
      if (!isTerminal(now.status) && !request.acknowledgeSupersede)
        return changed(`is ${now.status}`);
      const liveState = [...runs.values()].find((r) => r.slug === oldSlug);
      const next = setStatus({ ...liveState ?? now }, "superseded", `superseded by ${slug}`);
      if (!store.writeRun(next).written)
        return changed("advanced");
      store.ledger(oldSlug, { type: "superseded-by", by: slug, atLock: lock, acknowledged: !!request.acknowledgeSupersede });
      if (liveState) {
        Object.assign(liveState, next);
        request.onPredecessorSuperseded?.(liveState);
      }
      store.archive(oldSlug);
    } else {
      if (now)
        return changed("came back live");
      store.ledger(oldSlug, { type: "superseded-by", by: slug, atLock: lock, acknowledged: !!request.acknowledgeSupersede, note: "predecessor was already archived" });
    }
    store.ledger(slug, { type: "supersession", of: oldSlug, atLock: lockPrefix, acknowledged: !!request.acknowledgeSupersede });
  }
  return { ok: true, contract, lock, text, exec, state, rehearsal };
}
function commitStart(ports, admitted, request, extra = {}) {
  const { state, lock, text, rehearsal } = admitted;
  const { store } = ports;
  const existing = store.readRun(state.slug);
  if (request.provenance)
    state.provenance = request.provenance;
  if (existing && !isTerminal(existing.status))
    return { ok: false, code: "E_GOAL_LIVE", reason: `Refused: goal "${state.slug}" is already ${existing.status} in another session (${existing.sessionID}); no new run was started and that run is unchanged.` };
  const written = store.writeRun(state, existing ? { replace: true } : {}).written;
  if (!written)
    return { ok: false, code: "E_WRITE_REFUSED", reason: `Refused: the run record for "${state.slug}" on disk is a newer generation than this start; nothing was started. Inspect it, or reload, and start again.` };
  store.evidence(state.slug, state.runId, "contract", { lock, text });
  const snapshot = join13(store.locate(state.slug), "evidence", state.runId, "contract.yaml");
  mkdirSync4(dirname7(snapshot), { recursive: true });
  writeFileSync2(snapshot, text);
  if (rehearsal.length) {
    store.evidence(state.slug, state.runId, "rehearsal", { at: Date.now(), results: rehearsal });
    store.ledger(state.slug, { type: "rehearsal", turn: 0, baseline: rehearsal.map((r) => ({ id: r.id, pass: r.pass })) });
  }
  const start = {
    type: "start",
    runId: state.runId,
    sessionID: request.sessionID,
    source: request.source,
    lock,
    commit: state.base.commit,
    ...state.parentSessionID ? { parentSessionID: state.parentSessionID } : {},
    ...state.harness ? { harness: state.harness } : {},
    ...request.actor?.sessionID ? { actorSessionID: request.actor.sessionID } : {},
    ...request.actor?.agent ? { agent: request.actor.agent } : {},
    ...state.provenance ? { provenance: state.provenance } : {},
    authority: "guardrail",
    contractProvider: contractProvider(),
    ...extra.startFields
  };
  for (const event of [start, ...extra.events ?? []])
    store.ledger(state.slug, event);
  return { ok: true };
}

// src/cli/start-json.ts
var START_JSON_CODES = {
  E_USAGE: { exit: 2, meaning: "the slug or --session is missing, or a provenance flag is missing its value, repeated, or not a short single-line string" },
  E_SLUG: { exit: 1, meaning: "the slug is not a goal id (lower-case letters, digits and dashes)" },
  E_SESSION_BUSY: { exit: 1, meaning: "the session already owns a live goal" },
  E_GOAL_LIVE: { exit: 1, meaning: "the goal already has a live run in another session" },
  E_CONTRACT: { exit: 1, meaning: "no goal.yaml for the slug, or it is invalid" },
  E_LOCK: { exit: 1, meaning: "the contract changed after the launch review, or during the rehearsal" },
  E_TRIAGE: { exit: 1, meaning: "the kickoff triage found the same work already in flight" },
  E_CAPABILITY: { exit: 1, meaning: "the contract needs something this harness cannot provide" },
  E_SUPERSEDES: { exit: 1, meaning: "the supersedes pointer does not resolve, does not match, or its predecessor is live or changed" },
  E_WORKSPACE: { exit: 1, meaning: "the contract's workspace is not a git work-tree root inside the project" },
  E_REHEARSAL: { exit: 1, meaning: "a command check cannot run at all" },
  E_INTERRUPTED: { exit: 1, meaning: "the host went away during admission, or the bin got SIGINT, SIGTERM or SIGHUP; no run was created" },
  E_WRITE_REFUSED: { exit: 1, meaning: "the run record on disk is a newer generation; nothing was started" },
  E_INTERNAL: { exit: 1, meaning: "the bin failed unexpectedly (an unresolvable goal-store config, an uncaught error); the reason says how" }
};
var startSuccess = (slug, runId, harness, lock, provenance) => ({ ok: true, runId, slug, harness, lock, ...provenance ? { provenance } : {} });
var PROVENANCE_FLAGS = { "--actor": "actor", "--on-behalf-of": "onBehalfOf", "--delegation": "delegation", "--source": "source", "--agent": "agent" };
var START_VALUE_FLAGS = ["--session", ...Object.keys(PROVENANCE_FLAGS)];
var splitValueFlags = (args) => args.flatMap((arg) => {
  const eq = arg.indexOf("=");
  return eq > 0 && START_VALUE_FLAGS.includes(arg.slice(0, eq)) ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg];
});
var PROVENANCE_MAX = 200;
function parseProvenance(args, env = {}) {
  const provenance = {};
  const seen = new Set;
  const valid = (value) => !!value.trim() && value.length <= PROVENANCE_MAX && ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
  for (let i = 0;i < args.length; i++) {
    const name = args[i];
    if (!Object.hasOwn(PROVENANCE_FLAGS, name))
      continue;
    const value = args[++i];
    if (value === undefined || value.startsWith("--"))
      return { ok: false, reason: `${name} needs a value` };
    if (seen.has(name))
      return { ok: false, reason: `${name} is given more than once` };
    seen.add(name);
    if (value === "")
      continue;
    if (!valid(value))
      return { ok: false, reason: `${name} must be a single line of 1 to ${PROVENANCE_MAX} characters` };
    provenance[PROVENANCE_FLAGS[name]] = value;
  }
  for (const [key, variable] of [["actor", "CLEO_SESSION_ID"], ["agent", "CLEO_AGENT_ID"]]) {
    const value = env[variable];
    if (provenance[key] === undefined && value !== undefined && valid(value))
      provenance[key] = value;
  }
  return Object.keys(provenance).length ? { ok: true, provenance } : { ok: true };
}
function startRefusal(code, reason) {
  return { body: { ok: false, code, reason }, exit: START_JSON_CODES[code].exit };
}

// src/cli/goal-state.ts
import { existsSync as existsSync12, readFileSync as readFileSync12 } from "node:fs";
import { join as join14 } from "node:path";
var GOAL_STATE_SCHEMA = "open-goal.status/v1";

class GoalStateError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
function readTier(store, slug, archived) {
  const options = archived ? { archived: true } : {};
  const raw = store.readRunRaw(slug, options);
  if (!raw)
    return;
  const run = store.readRun(slug, options);
  if (run)
    return run;
  const where = archived ? "archived run.json" : "run.json";
  throw new GoalStateError("E_STATE_CORRUPT", raw.duplicates.length ? `the ${where} for "${slug}" repeats keys (${raw.duplicates.join(", ")}); it is not read as a run` : `the ${where} for "${slug}" is not a readable version-1 run record`);
}
function ledgerOf(dir) {
  const path = join14(dir, "ledger.jsonl");
  if (!existsSync12(path))
    return [];
  return readFileSync12(path, "utf8").split(`
`).filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}
function holdsOf(run, finished) {
  if (finished)
    return [];
  const holds = [];
  if (run.blocker)
    holds.push({ kind: "blocker", reason: run.blocker.reason, count: run.blocker.count, needs: run.blocker.needs ?? null });
  if (run.wait)
    holds.push({ kind: "wait", reason: run.wait.reason, until: run.wait.until });
  if (run.pending)
    holds.push({ kind: "pending", reason: run.pending.kind, since: run.pending.at });
  return holds;
}
function goalState(store, slug) {
  if (!SLUG_SHAPE.test(slug))
    throw new GoalStateError("E_STATUS", `"${slug}" is not a goal id. Use lower-case letters, digits and dashes, starting with a letter or a digit.`);
  const active = readTier(store, slug, false);
  const archived = active ? undefined : readTier(store, slug, true);
  const run = active ?? archived;
  if (!run) {
    const draft = store.readContract(slug) !== undefined;
    return { schema: GOAL_STATE_SCHEMA, slug, state: "missing", status: draft ? "draft" : null, runId: null, lock: null, harness: null, turn: null, lastTick: null, holds: [], updatedAt: null };
  }
  const dir = active ? store.locate(slug) : store.archivedPath(slug);
  const ledger = ledgerOf(dir);
  const started = ledger.findLastIndex((e) => e.type === "start" && e.runId === run.runId);
  const tick = started === -1 ? undefined : ledger.slice(started + 1).filter((e) => e.type === "turn" && e.kind === "tick").at(-1);
  const finished = isTerminal(run.status) || archived !== undefined;
  return {
    schema: GOAL_STATE_SCHEMA,
    slug,
    state: finished ? "finished" : "live",
    status: run.status,
    runId: run.runId,
    lock: run.lock,
    harness: run.harness?.name ?? null,
    turn: run.turn,
    lastTick: tick ? { at: tick.t, turn: Number(tick.turn) } : null,
    holds: holdsOf(run, finished),
    updatedAt: run.updatedAt,
    ...run.provenance ? { provenance: run.provenance } : {}
  };
}

// cli/ocg.ts
var argv = splitValueFlags(process.argv.slice(2));
var sub = argv[0];
var flag = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
var root = process.cwd();
var valueFlags = new Set(START_VALUE_FLAGS);
var positionals = (accept) => {
  const out = [];
  for (let i = 1;i < argv.length; i++) {
    const arg = argv[i];
    if (valueFlags.has(arg))
      i++;
    else if (accept(arg))
      out.push(arg);
  }
  return out;
};
var statusSlug = sub === "status" ? positionals((a) => a !== "--json")[0] : undefined;
var jsonOnce = argv.includes("--json") && (sub === "start" || statusSlug !== undefined);
var answered = false;
function answer(body, exit) {
  if (!answered) {
    answered = true;
    writeSync3(1, `${JSON.stringify(body)}
`);
  }
  process.exit(exit);
}
var why2 = (error) => error instanceof Error ? error.message : String(error);
var interrupted = false;
if (jsonOnce) {
  const fail = (code, reason) => {
    console.error(`ocg ${sub}: ${reason}`);
    answer(startRefusal(code, reason).body, startRefusal(code, reason).exit);
  };
  process.on("uncaughtException", (error) => fail("E_INTERNAL", why2(error)));
  process.on("unhandledRejection", (error) => fail("E_INTERNAL", why2(error)));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => {
      interrupted = true;
      fail("E_INTERRUPTED", `interrupted by ${signal}; no run was started by this command`);
    });
}
var store = (() => {
  try {
    return new Store(root);
  } catch (error) {
    if (jsonOnce)
      answer(startRefusal("E_INTERNAL", why2(error)).body, 1);
    throw error;
  }
})();
var USAGE = [
  "usage: cleo-goal --version",
  "       cleo-goal status --json [<slug>]   (with a slug: that goal's open-goal.status/v1 state, read-only)",
  "       cleo-goal rollup [--json]",
  "       cleo-goal install --project [--spec <npm-or-git spec>] [--json] [--dry-run]",
  "       cleo-goal export --json [--slug <slug>] [--out <file>]   (read-only bundle of every goal folder)",
  "       cleo-goal export --verify <bundle>   (exit 1 on any mismatch with the disk)",
  "       cleo-goal migrate [--confirm]   (dry run by default; copies legacy goals into the active store)",
  "       cleo-goal tick   (reads the harness Stop JSON on stdin; writes JSON on stdout)",
  "usage: ocg tick   (alias; same contract)",
  "       cleo-goal claim --summary <text> [--evidence C1=<note> ...]",
  "       cleo-goal start <slug> --session <harness session id> [--actor <id>] [--on-behalf-of <id>] [--delegation <ref>] [--source <text>] [--agent <name>] [--json]   (start a validated goal on this harness)"
];
var usage = () => {
  for (const line of USAGE)
    console.error(line);
  process.exit(2);
};
if (sub === "--version" || sub === "-v" || sub === "version") {
  process.stdout.write(`cleo-goal ${package_default.version}
`);
  process.exit(0);
}
if (sub !== "tick" && sub !== "status")
  await loadContractProvider().catch((error) => {
    if (jsonOnce)
      answer(startRefusal("E_INTERNAL", why2(error)).body, 1);
    throw error;
  });
if (sub === "status") {
  if (!argv.includes("--json"))
    usage();
  if (statusSlug !== undefined) {
    let state;
    try {
      state = goalState(store, statusSlug);
    } catch (error) {
      answer({ ok: false, code: error instanceof GoalStateError ? error.code : "E_INTERNAL", reason: why2(error) }, 1);
    }
    answer(state, 0);
  }
  try {
    const input = statusRollupInput(store);
    const cleo = input ? await readRollup(input.targets, cleoRunner(), input.goal) : undefined;
    process.stdout.write(`${JSON.stringify(goalStatus(store, Date.now(), cleo ? { cleo } : {}))}
`);
    process.exit(0);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, error: error instanceof Error ? error.message : String(error) })}
`);
    process.exit(1);
  }
}
if (sub === "rollup") {
  const input = statusRollupInput(store);
  if (!input) {
    process.stdout.write(`No CLEO rollup: the live goal's contract has no cleo saga/epics/tasks.
`);
    process.exit(0);
  }
  const rollup = await readRollup(input.targets, cleoRunner(), input.goal);
  process.stdout.write(argv.includes("--json") ? `${JSON.stringify(rollup)}
` : `${cleoRollupReport(rollup)}
`);
  process.exit(0);
}
if (sub === "export") {
  const verify = flag("--verify");
  const slug = flag("--slug");
  const out = flag("--out");
  if (verify !== undefined) {
    if (!verify || verify.startsWith("--"))
      usage();
    let text;
    try {
      text = readFileSync13(verify, "utf8");
    } catch (error) {
      console.error(`ocg export --verify: cannot read ${verify}: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    const result = verifyBundle(root, text);
    process.stdout.write(`${JSON.stringify(result)}
`);
    process.exit(result.ok ? 0 : 1);
  }
  if (!argv.includes("--json") || argv.includes("--slug") && (!slug || slug.startsWith("--")) || argv.includes("--out") && (!out || out.startsWith("--")))
    usage();
  try {
    const text = canonicalJson(exportGoals(root, slug === undefined ? {} : { slug }));
    if (out === undefined)
      process.stdout.write(text);
    else {
      const target = assertOutsideStores(root, out);
      writeFileSync3(target, text);
      const bundle = JSON.parse(text);
      process.stdout.write(`${JSON.stringify({ ok: true, out: target, goals: bundle.goals.length, bytes: Buffer.byteLength(text) })}
`);
    }
    process.exit(0);
  } catch (error) {
    console.error(`ocg export: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
if (sub === "migrate") {
  try {
    const source = new Store(root, resolveStoreRoots(root, { goalsDir: LEGACY_GOALS_REL }));
    const target = resolveStoreRoots(root);
    const result = argv.includes("--confirm") ? executeStoreMigration(source, target, { confirm: true }) : planStoreMigration(source, target);
    process.stdout.write(`${JSON.stringify(result, null, 2)}
`);
    process.exit(0);
  } catch (error) {
    console.error(`ocg migrate: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
if (sub === "install") {
  const spec = flag("--spec") ?? `${PACKAGE_NAME}@${package_default.version}`;
  if (!argv.includes("--project") || spec.startsWith("--"))
    usage();
  const json = argv.includes("--json");
  try {
    const result = installProject(root, spec, { dryRun: argv.includes("--dry-run") });
    process.stdout.write(json ? `${JSON.stringify(result)}
` : `${result.action}: ${result.spec} in ${result.file}
`);
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!(error instanceof InstallError))
      console.error(`cleo-goal install: ${message}`);
    process.stdout.write(json ? `${JSON.stringify({ schemaVersion: 1, error: message })}
` : `error: ${message}
`);
    process.exit(1);
  }
}
if (sub === "start") {
  let refuse = function(code, reason) {
    console.error(`ocg start: ${reason}`);
    const refusal = startRefusal(code, reason);
    answer(json ? refusal.body : { ok: false, slug, reason }, json ? refusal.exit : 1);
  };
  const slug = positionals((a) => !a.startsWith("-"))[0];
  const sessionID = flag("--session");
  const json = argv.includes("--json");
  const parsed = parseProvenance(argv.slice(1), process.env);
  if (!slug || slug.startsWith("-") || !sessionID || sessionID.startsWith("--") || !parsed.ok) {
    const line = `${parsed.ok ? "" : `ocg start: ${parsed.reason}
`}usage: cleo-goal start <slug> --session <the harness session id that will do the work> [--actor <id>] [--on-behalf-of <id>] [--delegation <ref>] [--source <text>] [--agent <name>] [--json]`;
    console.error(line);
    if (json)
      answer(startRefusal("E_USAGE", line).body, 2);
    process.exit(2);
  }
  const provenance = parsed.provenance;
  const adapter = tickAdapter(process.env);
  if (adapter.identity().name === "unknown")
    console.error('ocg start: warning: CLEO_HOOK_PROVIDER is not set or is not recognised, so the run will record its harness as "unknown". Set it to claude-code or codex, as `cleo goal install` does.');
  const actor = { sessionID: provenance?.actor, agent: provenance?.agent };
  const ports = { root, runs: new Map, store, cache: new Map };
  const started = await (async () => {
    const admitted = await admitStart(ports, { slug, sessionID, source: "command", adapter, actor, interrupted: () => interrupted });
    if (!admitted.ok)
      return admitted;
    const committed = commitStart(ports, admitted, { sessionID, source: "command", actor, provenance });
    return committed.ok ? admitted : committed;
  })().catch((error) => ({ ok: false, code: "E_INTERNAL", reason: why2(error) }));
  if (!started.ok)
    refuse(started.code, started.reason);
  const harness = adapter.identity().name;
  console.error(`ocg start: started ${slug} (run ${started.state.runId}) for session ${sessionID} on ${harness}`);
  answer(json ? startSuccess(slug, started.state.runId, harness, started.lock, provenance) : { ok: true, slug, runId: started.state.runId, sessionID, harness, lock: started.lock, ...provenance ? { provenance } : {} }, 0);
}
if (sub === "claim") {
  const summary = flag("--summary") ?? "";
  if (!summary) {
    console.error("usage: ocg claim --summary <text> [--evidence C1=<note> ...]");
    process.exit(2);
  }
  const evidence = {};
  for (let i = 0;i < argv.length; i++) {
    if (argv[i] !== "--evidence")
      continue;
    const pair = argv[i + 1] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0)
      evidence[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const live = store.slugs().map((slug) => store.readRun(slug)).filter((state) => Boolean(state) && !["complete", "failed", "aborted", "superseded"].includes(state.status)).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
  if (!live) {
    console.error("no live goal here; nothing to claim");
    process.exit(1);
  }
  live.claim = { at: Date.now(), turn: live.turn, summary, evidence };
  live.updatedAt = Date.now();
  store.writeRun(live);
  store.ledger(live.slug, { type: "claim", turn: live.turn, source: "ocg-claim", evidence: Object.keys(evidence).length });
  console.error(`ocg claim: recorded on ${live.slug} (turn ${live.turn})`);
  process.stdout.write(`${JSON.stringify({ ok: true, slug: live.slug, turn: live.turn, criteria: Object.keys(evidence) })}
`);
  process.exit(0);
}
if (sub !== "tick")
  usage();
var readStdin = async () => {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin)
    text += chunk;
  return text;
};
var payload = await readStdin().catch(() => "");
if (payload.trim())
  console.error(`ocg tick: received ${payload.length} bytes of Stop payload`);
var result = await tick({
  root,
  store,
  fingerprint: () => fingerprint(root),
  payload,
  deadlineAt: tickDeadlineAt(process.env),
  recentEvents: (slug, n) => store.recent(slug, n),
  readTranscriptFrom,
  verify: (state, contract, contractText, budget) => verifyClaim(contract, state, { root, contractText, shell: boundedShell(runShell, budget.remainingMs) })
}).catch((error) => {
  console.error(`ocg tick: failed (${error instanceof Error ? error.message : String(error)}); holding the session`);
  return { stdout: JSON.stringify({ final: false }), log: [] };
});
for (const line of result.log)
  console.error(line);
if (result.stdout)
  process.stdout.write(`${result.stdout}
`);
process.exit(0);
