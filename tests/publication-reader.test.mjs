import test from 'node:test';
import assert from 'node:assert/strict';
import {mergePublicationPosts} from '../src/services/publicationFeed.mjs';

test('edited edition wins over raw daily issue without changing its text or slug', () => {
 const edited = {id:'row-id',sourceId:'2026-10-28',title:'Edited',content:'Reviewed text',slug:'keep-me',publishedAt:'2026-10-28T00:00:00Z'};
 const entries = [{id:'2026-10-28',title:'Raw',newsletter:'Raw text',publishedAt:'2026-10-28T00:00:00Z'}];
 assert.deepEqual(mergePublicationPosts([edited],entries),[edited]);
});
test('new issue preserves full text and source date while old archive remains', () => {
 const old={id:'old',sourceId:'old',content:'Legacy archive',publishedAt:'2025-01-01T00:00:00Z'};
 const entry={id:'2026-11-30',title:'Today',newsletter:'Exact text\nwith newline',publishedAt:'2026-11-30T00:00:00Z',relatedArticles:'https://example.org'};
 const result=mergePublicationPosts([old],[entry]);
 assert.equal(result.length,2);assert.equal(result[0].content,entry.newsletter);
 assert.equal(result[0].sourceId,entry.id);assert.equal(result[0].publishedAt,entry.publishedAt);
 assert.deepEqual(result[1],old);
});
test('empty daily set keeps all published editions',()=>assert.deepEqual(mergePublicationPosts([],[]),[]));
