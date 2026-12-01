import test from 'node:test';
import assert from 'node:assert/strict';
import {validArticleAnalysis} from '../src/services/analysisValidation.mjs';
const good={score:40,analysisSummary:'Synthetic test summary',detectedTerms:[],keishaTranslation:'Synthetic test translation'};
test('extraction sentinel, null and partial object are not decoder results',()=>{for(const x of ['Extraction Succeeded',null,{},[],{score:40}]) assert.equal(validArticleAnalysis(x),false);});
test('valid analysis with zero detected terms is allowed',()=>assert.equal(validArticleAnalysis(good),true));
test('bad nested terms and blank translation are refused',()=>{for(const x of [{...good,detectedTerms:[null]},{...good,detectedTerms:[{term:'x'}]},{...good,keishaTranslation:''}])assert.equal(validArticleAnalysis(x),false);});
test('nonfinite, nonnumeric and out-of-range scores are refused',()=>{for(const score of [NaN,Infinity,'40',-1,101])assert.equal(validArticleAnalysis({...good,score}),false);});
