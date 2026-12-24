'use strict';

// 二叉堆（优先队列）。
//
// 元素在堆里存成 { value, seq }：seq 是入堆序号，用于「优先级相同时先入先出」。
// 比较函数拿到的是 value，seq 只在优先级相等时兜底，所以这个堆是稳定的。

/** 比较两个堆节点：先比 value，相等再比入堆序号。 */
function compareNodes(heap, left, right) {
  return heap.compare(left.value, right.value) || left.seq - right.seq;
}

/** 交换数组里的两个位置。 */
function swap(data, i, j) {
  const temp = data[i];
  data[i] = data[j];
  data[j] = temp;
}

/** 上浮：新元素一路跟父节点比，比父小就换上去。O(log n)。 */
function siftUp(heap, index) {
  let i = index;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (compareNodes(heap, heap.data[parent], heap.data[i]) <= 0) break;
    swap(heap.data, parent, i);
    i = parent;
  }
}

/** 下沉：堆顶换了新元素后，跟较小的孩子交换，直到不小于两个孩子。O(log n)。 */
function siftDown(heap, index) {
  let i = index;
  for (;;) {
    const data = heap.data;
    const left = i * 2 + 1;
    const right = left + 1;
    let smallest = i;
    if (left < data.length && compareNodes(heap, data[left], data[smallest]) < 0) smallest = left;
    if (right < data.length && compareNodes(heap, data[right], data[smallest]) < 0) smallest = right;
    if (smallest === i) break;
    swap(data, i, smallest);
    i = smallest;
  }
}

/** 创建空的最小堆；compare 返回负数表示 a 优先。O(1)。 */
function createMinHeap(compare = (a, b) => a - b) {
  return { data: [], compare, sequence: 0 };
}

/** 入堆。O(log n)。 */
function push(heap, item) {
  heap.data.push({ value: item, seq: heap.sequence++ });
  siftUp(heap, heap.data.length - 1);
}

/** 弹出最小元素；空堆返回 undefined（不抛错）。O(log n)。 */
function pop(heap) {
  if (!heap.data.length) return undefined;
  const top = heap.data[0].value;
  const last = heap.data.pop();
  // 把末尾元素提到堆顶再下沉；pop 已经把它从数组里摘掉了。
  if (heap.data.length) {
    heap.data[0] = last;
    siftDown(heap, 0);
  }
  return top;
}

/** 看堆顶但不出堆；空堆返回 undefined。O(1)。 */
function peek(heap) {
  return heap.data.length ? heap.data[0].value : undefined;
}

/** 元素个数。O(1)。 */
function size(heap) {
  return heap.data.length;
}

/** 清空。O(1)。 */
function clear(heap) {
  heap.data = [];
}

/** 一次性建堆：先铺平再从一半位置往前下沉。O(n)。 */
function heapify(array, compare) {
  const heap = createMinHeap(compare);
  heap.data = array.map(value => ({ value, seq: heap.sequence++ }));
  for (let i = (heap.data.length >> 1) - 1; i >= 0; i--) siftDown(heap, i);
  return heap;
}

/** 入堆后立刻弹出：比 push + pop 少一次下沉。O(log n)。 */
function pushPop(heap, item) {
  push(heap, item);
  return pop(heap);
}

module.exports = { createMinHeap, push, pop, peek, size, clear, heapify, pushPop };
