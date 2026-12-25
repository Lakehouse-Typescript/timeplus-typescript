/**
 * The program that runs functions of users in a process of Python. It gets requests on descriptor 3, answers them on descriptor 4 one after
 * the other, and ends when its standard input is closed, even while the code of a user is busy.
 *
 * A message starts with the lengths of its two parts. The first one is JSON, the second one the memory of all arrays in it, for which the
 * JSON has `{"$": [start, bytes, type]}`. The requests are those of `wire.ts`.
 */
export const pythonKernel = String.raw`
def serve():
    import builtins, gc, json, os, signal, struct, sys, threading, time, types, uuid
    from array import array
    from datetime import date, datetime, timedelta, timezone
    from io import BytesIO
    from itertools import accumulate, chain
    from operator import index

    EPOCH_DAY = date(1970, 1, 1).toordinal()
    NO_ZONE = 2**31 - 1
    MICROSECOND = timedelta(microseconds=1)

    class Failure(Exception):
        """What the engine gets as an error."""

        def __init__(self, code, message):
            self.code = code
            self.message = message

    class Doubt(Exception):
        """Values are not simply of the right type, and have to be looked at one by one."""

    # Messages

    def shown(value):
        """Texts end at a zero."""
        return str(value).partition("\0")[0]

    def explain(error):
        """The text of an error of the user's code, with the lines where it was."""
        try:
            text = shown(error) + ": \n"
        except Exception as other:
            return "DB::Exception: Convert Python varible to string error, detail message : " + explain(other)
        trace = error.__traceback__
        while trace and trace.tb_frame.f_code.co_filename == "<string>":
            trace = trace.tb_next
        if trace:
            while trace:
                code = trace.tb_frame.f_code
                text += f'File "{code.co_filename}", line {trace.tb_lineno}, in {code.co_name}\n'
                trace = trace.tb_next
            text += "\n"
        return text

    def internal(message):
        return Failure("UDF_INTERNAL_ERROR", message)

    def run(function, *args):
        try:
            return function(*args)
        except (KeyboardInterrupt, GeneratorExit):
            raise Failure("QUERY_WAS_CANCELLED", "Query was cancelled") from None
        except BaseException as error:
            raise Failure("UDF_RUNNING_ERROR", "UDF running error, detail message: " + explain(error)) from None

    # Columns to lists

    def to_list(column):
        kind = column["kind"]
        if kind == "number":
            return column["data"].tolist()
        if kind == "bool":
            return list(map(bool, column["data"]))
        if kind == "text":
            return list(map(BytesIO(column["chars"]).read, column["lengths"].tolist()))
        if kind == "days":
            return [date.fromordinal(day + EPOCH_DAY) for day in column["data"].tolist()]
        if kind == "time":
            zone = timezone(timedelta(seconds=column["zoneOffset"]), column["zone"])
            epoch = datetime(1970, 1, 1, tzinfo=zone)
            return [epoch + timedelta(0, int(seconds), micros) for seconds, micros in zip(column["data"], column["micros"])]
        if kind == "nullable":
            nulls = column["nulls"].tolist()
            data = column["data"]
            if data["kind"] == "unknown":
                if 0 in nulls:
                    refuse_type(data)
                return [None] * len(nulls)
            return [None if is_null else value for is_null, value in zip(nulls, to_list(data))]
        if kind == "array":
            values = to_list(column["data"])
            offsets = column["offsets"].tolist()
            return [values[start:end] for start, end in zip(offsets, offsets[1:])]
        if kind == "tuple":
            if not column["elements"]:
                return [()] * column["size"]
            return list(zip(*map(to_list, column["elements"])))
        if kind == "map":
            keys = to_list(column["keys"])
            values = to_list(column["values"])
            offsets = column["offsets"].tolist()
            return [dict(zip(keys[start:end], values[start:end])) for start, end in zip(offsets, offsets[1:])]
        if column["size"] > 0:
            refuse_type(column)
        return []

    def refuse_type(column):
        raise internal(f"Failed to convert {column['type']} to Python object")

    # Values to columns. The fast way works for whole lists; what it does not take is looked at value by value, which also finds the error.

    def kinds_of(values):
        return set(map(type, values))

    def expect(values, *kinds):
        if not kinds_of(values) <= set(kinds):
            raise Doubt

    def defaults(shape, count):
        """Something for the places where a value is missing."""
        kind = shape["kind"]
        if kind == "tuple":
            return [tuple(defaults(one, 1)[0] for one in shape["of"])] * count
        value = {
            "integer": 0, "float": 0.0, "bool": False, "text": b"", "days": date(1970, 1, 1), "time": datetime(1970, 1, 1), "array": [], "map": {},
        }.get(kind)
        return [value] * count

    def encoded(text):
        """Proton takes a str as text that ends at a zero, and bytes as they are."""
        return text.encode().partition(b"\0")[0]

    def texts_of(values):
        """The bytes of texts, all of them at once if possible."""
        kinds = kinds_of(values)
        if kinds == {str}:
            whole = "".join(values)
            if "\0" in whole:
                values = list(map(encoded, values))
            elif whole.isascii():
                return {"kind": "text", "lengths": array("I", map(len, values)), "chars": whole.encode()}
            else:
                values = list(map(str.encode, values))
        elif not kinds <= {bytes}:
            if not kinds <= {bytes, str}:
                raise Doubt
            values = [encoded(value) if type(value) is str else value for value in values]
        return {"kind": "text", "lengths": array("I", map(len, values)), "chars": b"".join(values)}

    def offsets_of(values):
        return array("I", accumulate(map(len, values), initial=0))

    def to_column(values, shape):
        kind = shape["kind"]
        if kind == "integer":
            return {"kind": "number", "data": array(shape["code"], values)}
        if kind == "float":
            expect(values, float)
            return {"kind": "number", "data": array(shape["code"], values)}
        if kind == "bool":
            expect(values, bool)
            return {"kind": "bool", "data": bytes(values)}
        if kind == "text":
            return texts_of(values)
        if kind == "days":
            expect(values, date, datetime)
            return {"kind": "days", "data": array("i", [value.toordinal() - EPOCH_DAY for value in values])}
        if kind == "time":
            expect(values, datetime)
            seconds = array("d")
            micros = array("i")
            offsets = array("i")
            for value in values:
                offset = NO_ZONE if value.tzinfo is None else offset_of(value)
                clock = (value.toordinal() - EPOCH_DAY) * 86400 + value.hour * 3600 + value.minute * 60 + value.second
                if is_too_late(clock, offset, shape):
                    raise Doubt
                seconds.append(clock)
                micros.append(value.microsecond)
                offsets.append(offset)
            return {"kind": "time", "data": seconds, "micros": micros, "offsets": offsets}
        if kind == "nullable":
            nulls = bytes([value is None for value in values])
            inner = shape["of"]
            if 1 in nulls:
                if inner["kind"] == "unknown":
                    if 0 in nulls:
                        raise Doubt
                    return {"kind": "nullable", "nulls": nulls, "data": {"kind": "none", "size": len(values)}}
                missing = defaults(inner, 1)[0]
                values = [missing if value is None else value for value in values]
            return {"kind": "nullable", "nulls": nulls, "data": to_column(values, inner)}
        if kind == "array":
            expect(values, list)
            return {"kind": "array", "offsets": offsets_of(values), "data": to_column(list(chain.from_iterable(values)), shape["of"])}
        if kind == "tuple":
            expect(values, tuple, list)
            shapes = shape["of"]
            if not set(map(len, values)) <= {len(shapes)}:
                raise Doubt
            elements = list(zip(*values)) if values else [()] * len(shapes)
            return {"kind": "tuple", "size": len(values), "elements": [to_column(one, of) for one, of in zip(elements, shapes)]}
        if kind == "map":
            expect(values, dict)
            keys = list(chain.from_iterable(values))
            inner = list(chain.from_iterable(map(dict.values, values)))
            return {"kind": "map", "offsets": offsets_of(values), "keys": to_column(keys, shape["keys"]), "values": to_column(inner, shape["values"])}
        if values and kind == "unknown":
            raise Doubt
        return {"kind": "none", "size": len(values)}

    def text_of(value):
        try:
            return shown(value)
        except Exception as error:
            raise internal("Convert Python varible to string error, detail message : " + explain(error)) from None

    def refuse(name, value, reason=None):
        raise internal(f"Failed to convert Python object to {name} {text_of(value)}" + ("" if reason is None else ": " + reason))

    def is_too_late(clock, offset, shape):
        """Nanoseconds since 1970 have to fit into 64 bits."""
        return shape["isNano"] and clock - (0 if offset == NO_ZONE else offset) > 2**63 // 10**9

    def offset_of(value):
        """Seconds east of UTC, if the time knows them."""
        try:
            offset = value.utcoffset()
        except Exception:
            offset = None
        return NO_ZONE if offset is None else int(offset.total_seconds())

    LIMITS = {
        "b": (True, -(2**63), 2**63), "h": (True, -(2**63), 2**63), "i": (True, -(2**63), 2**63), "q": (True, -(2**63), 2**63),
        "B": (False, 0, 2**64), "H": (False, 0, 2**64), "I": (False, 0, 2**64), "Q": (False, 0, 2**64),
    }
    BITS = {"b": 8, "h": 16, "i": 32, "q": 64}

    def checked_integer(value, code):
        is_signed, least, most = LIMITS[code]
        name = "long" if is_signed else "unsigned long"
        try:
            number = index(value)
        except BaseException as error:
            refuse(name, value, explain(error))
        if number < least:
            reason = "can't convert negative int to unsigned" if code == "Q" else "can't convert negative value to unsigned int"
            refuse(name, value, (("int too big to convert" if code == "q" else "Python int too large to convert to C long") if is_signed else reason) + ": \n")
        if number >= most:
            reason = "int too big to convert" if code in "qQ" else "Python int too large to convert to C " + name
            refuse(name, value, reason + ": \n")
        bits = BITS[code.lower()]
        number = int(number) & ((1 << bits) - 1)
        return number - (1 << bits) if is_signed and number >> (bits - 1) else number

    def checked(value, shape):
        """The value in the form that to_column takes, or an error."""
        kind = shape["kind"]
        if kind == "integer":
            return checked_integer(value, shape["code"])
        if kind == "float":
            return float(value) if isinstance(value, float) else refuse("float", value)
        if kind == "bool":
            return value if isinstance(value, bool) else refuse("bool", value)
        if kind == "text":
            if isinstance(value, bytes):
                return bytes(value)
            if not isinstance(value, str):
                refuse("string", value)
            try:
                return encoded(str(value))
            except UnicodeEncodeError as error:
                refuse("string", value.encode(errors="backslashreplace").decode(), explain(error))
        if kind == "days":
            return date(value.year, value.month, value.day) if isinstance(value, date) else refuse(shape["name"], value)
        if kind == "time":
            if not isinstance(value, datetime):
                refuse(shape["name"], value)
            offset = offset_of(value)
            clock = (value.toordinal() - EPOCH_DAY) * 86400 + value.hour * 3600 + value.minute * 60 + value.second
            if is_too_late(clock, offset, shape):
                refuse(shape["name"], value, "DB::Exception: Decimal math overflow")
            zone = None if offset == NO_ZONE else timezone(timedelta(seconds=offset))
            return datetime(value.year, value.month, value.day, value.hour, value.minute, value.second, value.microsecond, tzinfo=zone)
        if kind == "nullable":
            return None if value is None else checked(value, shape["of"])
        if kind == "array":
            return [checked(one, shape["of"]) for one in value] if isinstance(value, list) else refuse("Array", value)
        if kind == "tuple":
            shapes = shape["of"]
            if not isinstance(value, (tuple, list)):
                refuse("Tuple", value)
            if len(value) != len(shapes):
                refuse("Tuple", value, f"expected {len(shapes)} elements, got {len(value)}")
            return tuple(checked(one, of) for one, of in zip(value, shapes))
        if kind == "map":
            if not isinstance(value, dict):
                refuse("Map", value)
            return dict((checked(key, shape["keys"]), checked(one, shape["values"])) for key, one in value.items())
        if kind == "unknown":
            raise internal(f"Failed to convert Python object {value!r} to {shape['type']}")
        return value

    def results(values, shape):
        try:
            return to_column(values, shape)
        except (Doubt, TypeError, OverflowError, UnicodeEncodeError):
            return to_column([checked(value, shape) for value in values], shape)

    # Functions

    class Module:
        """The code of a user as a module of its own."""

        def __init__(self, request):
            self.function_name = request["name"]
            self.module_name = "module_" + str(uuid.uuid4()).replace("-", "_")
            module = types.ModuleType(self.module_name)
            modules.append(self)
            sys.modules[self.module_name] = module
            self.globals = module.__dict__
            self.globals["__annotations__"] = {}
            self.globals["__builtins__"] = builtins
            try:
                code = compile(bytes(request["source"]), "", "exec", dont_inherit=True)
            except BaseException as error:
                raise Failure("UDF_COMPILE_ERROR", "the Python UDF is invalid. Detail error: " + explain(error)) from None
            run(exec, code, self.globals)

        def find(self, name, message):
            try:
                return getattr(sys.modules[self.module_name], name)
            except Exception:
                raise internal(message) from None

        def function(self, name):
            return self.find(name, f"The python function name is not the same as the user defined function name: {name}")

        def user_class(self):
            name = self.function_name
            return self.find(name, f"The python class name is not the same as the user defined function name: {name}")

        def run_hook(self, hook):
            if not hook:
                return
            if "problem" in hook:
                raise Failure("BAD_ARGUMENTS", hook["problem"])
            run(self.function(hook["name"]), *hook["args"])

        def unload(self):
            """Forgets all variables. They become None first, so that what still runs at the end finds them."""
            for name in list(self.globals):
                if name != "__builtins__":
                    self.globals[name] = None
            sys.modules.pop(self.module_name, None)

    def check(request):
        module = Module(request)
        hook = request.get("hook")
        own_emit = False
        if request["isAggregate"]:
            owner = module.user_class()
            if not hook:
                owner = run(owner)
            for name in ("process", "finalize"):
                if attribute(owner, name) is None:
                    raise internal(f"The python class does not have the method: {name}")
            own_emit = has_own_emit(owner)
        else:
            module.function(module.function_name)
        if hook:
            name = hook["name"]
            module.find(name, f"The init function '{name}' configured via 'init_function_name' is not defined in the UDF source")
        return {"ownEmit": own_emit}

    def attribute(owner, name):
        try:
            return getattr(owner, name, None)
        except Exception:
            return None

    def has_own_emit(owner):
        try:
            return bool(attribute(owner, "has_customized_emit"))
        except Exception:
            return False

    class Scalar:
        def __init__(self, request):
            self.module = Module(request)
            self.module.run_hook(request.get("hook"))
            self.function = self.module.function(request["name"])
            self.result = request["result"]

        def call(self, request):
            returned = run(self.function, *map(to_list, request["args"]))
            if self.result["kind"] == "none":
                return {"data": {"kind": "none", "size": 0}}
            if not isinstance(returned, list):
                refuse("list", returned)
            return {"data": results(returned, self.result)}

    class State:
        """An instance of the class of a user, with its methods."""

        def __init__(self, owner):
            self.instance = instance = run(owner)
            for name in ("process", "finalize"):
                try:
                    setattr(self, name, getattr(instance, name))
                except Exception as error:
                    raise internal("Failed to get attribute: " + explain(error)) from None
            self.merge = attribute(instance, "merge")
            self.serialize = attribute(instance, "serialize")
            self.deserialize = attribute(instance, "deserialize")
            self.emits = 0

    class Aggregate:
        def __init__(self, request):
            self.module = Module(request)
            self.module.run_hook(request.get("hook"))
            self.owner = self.module.user_class()
            self.own_emit = has_own_emit(run(self.owner))
            self.result = request["result"]
            self.states = {}

        def create(self, request):
            for state in request["states"]:
                self.states[state] = State(self.owner)
            return {}

        def process(self, request):
            args = list(map(to_list, request["args"]))
            nothing = [[] for _ in args]
            counts = array("I")
            start = 0
            for state, end in zip(request["states"], request["ends"]):
                state = self.states[state]
                rows = (values[start:end] for values in args)
                # Among groups there is a call for each row. The first one gets them all.
                for _ in range(end - start if request["isGrouped"] else 1):
                    returned = run(state.process, *rows)
                    if self.own_emit:
                        state.emits = self.emits_of(returned)
                    rows = nothing
                start = end
                counts.append(state.emits)
            return {"counts": counts} if self.own_emit else {}

        def emits_of(self, returned):
            if returned is None:
                return 0
            if not isinstance(returned, int) or not 0 <= returned < 2**32:
                raise internal("Python UDA has customized emit strategy, but the return value is not an intege or bool")
            return int(returned)

        def finalize(self, request):
            values = []
            counts = array("I")
            for state in request["states"]:
                state = self.states[state]
                if self.own_emit and state.emits == 0:
                    counts.append(0)
                    continue
                returned = run(state.finalize)
                if self.own_emit:
                    if not isinstance(returned, list):
                        refuse("list", returned)
                    values.extend(returned)
                    counts.append(len(returned))
                    state.emits = 0
                else:
                    values.append(returned)
                    counts.append(1)
            return {"data": results(values, self.result), "counts": counts}

        def serialize(self, request):
            saved = []
            for state in request["states"]:
                method = self.states[state].serialize
                if method is None:
                    raise internal("Python UDF does not have serialize method")
                returned = run(method)
                if not isinstance(returned, bytes):
                    raise internal(f"expected bytes, {type(returned).__name__} found")
                saved.append(bytes(returned))
            return {"data": to_column(saved, {"kind": "text"})}

        def restored(self, saved):
            state = State(self.owner)
            if state.deserialize is None:
                raise internal("Python UDF does not have deserialize method")
            run(state.deserialize, saved)
            return state

        def deserialize(self, request):
            for state, saved in zip(request["states"], to_list(request["data"])):
                self.states[state] = self.restored(saved)
            return {}

        def merge_into(self, state, other):
            if state.merge is None:
                raise internal("Python UDF does not have merge method, not implemented")
            run(state.merge, other.instance)

        def merge(self, request):
            others = programs[request["program"]].states if "program" in request else self.states
            for state, other in zip(request["states"], request["from"]):
                self.merge_into(self.states[state], others[other])
            return {}

        def mergeSaved(self, request):
            for state, saved in zip(request["states"], to_list(request["data"])):
                self.merge_into(self.states[state], self.restored(saved))
            return {}

        def drop(self, request):
            for state in request["states"]:
                self.states.pop(state, None)
            return {}

    # Tables

    def listed(iterable):
        try:
            return list(iterable)
        except BaseException as error:
            raise internal("Failed to convert Python iterable to list: " + explain(error)) from None

    def is_iterable(value):
        try:
            return hasattr(value, "__iter__") or hasattr(type(value), "__getitem__")
        except Exception:
            return False

    def rows_of(given, width):
        """A list of rows can also be given as one row, as anything else that has them, and without tuples if there is one column."""
        if isinstance(given, list):
            if width != 1 or not given or isinstance(given[0], (list, tuple)):
                return given
            return [(value,) for value in given]
        if isinstance(given, tuple):
            if width == 1 or not given:
                return rows_of(list(given), width)
            return list(given) if isinstance(given[0], (list, tuple)) else [given]
        if not isinstance(given, (str, bytes, bytearray)) and is_iterable(given):
            rows = listed(given)
            return rows_of(rows, width) if width == 1 else rows
        return [(given,)] if width == 1 else given

    def attempt(owner, name):
        """Calls a method that need not be there."""
        method = attribute(owner, name)
        if method is None:
            return False
        try:
            method()
            return True
        except BaseException:
            return False

    class Table:
        """A function that gives rows, takes them, or makes others out of them."""

        def __init__(self, request):
            self.is_open = False
            self.is_busy = False
            self.iterator = None
            self.last = request["last"]
            self.shape = request["result"]
            self.wanted = request["wanted"]
            self.mode = request["mode"]
            self.module = Module(request)
            self.module.globals.update(request["variables"])
            self.is_open = True
            tables.append(self)
            try:
                self.module.run_hook(request.get("hook"))
                self.function = self.module.function(request["name"])
            except Failure:
                self.close()
                raise

        def finish(self):
            """Calls the functions for the end, each of them even if one fails. The first error counts."""
            if not self.is_open:
                return
            self.is_open = False
            iterator, self.iterator, self.function = self.iterator, None, None
            if iterator is not None:
                attempt(iterator, "close")
                del iterator
            failures = []
            for name in self.last:
                try:
                    run(self.module.function(name))
                except Failure as failure:
                    failures.append(failure)
            self.module.unload()
            modules.remove(self.module)
            tables.remove(self)
            if failures:
                raise failures[0]

        def close(self):
            try:
                self.finish()
            except Failure:
                pass

        def carefully(self, step, *args):
            """Runs code that can be interrupted, and ends everything if it fails."""
            try:
                self.is_busy = True
                try:
                    return step(*args)
                finally:
                    self.is_busy = False
            except Failure:
                self.close()
                raise
            except KeyboardInterrupt:
                self.close()
                raise Failure("QUERY_WAS_CANCELLED", "Query was cancelled") from None

        def gives_step_by_step(self, returned):
            if type(returned) in (types.CoroutineType, types.AsyncGeneratorType):
                raise Failure(
                    "UNSUPPORTED",
                    "Python external stream does not support coroutine/async generator results. "
                    "Return a synchronous iterator (implementing __iter__/__next__) or a list.",
                )
            is_iterator = hasattr(type(returned), "__next__")
            if self.mode == "streaming" and not is_iterator:
                raise Failure("BAD_ARGUMENTS", "Python external stream streaming mode requires generator result")
            if self.mode == "batch" and is_iterator:
                raise Failure("BAD_ARGUMENTS", "Python external stream batch mode requires list result")
            return is_iterator

        def rows(self, given):
            rows = rows_of(given, len(self.shape["of"]))
            return rows if isinstance(rows, list) else refuse("list", rows)

        def columns(self, rows):
            """Makes all columns, and gives those that are wanted."""
            elements = results(rows, self.shape)["elements"]
            return {"data": {"kind": "tuple", "size": len(rows), "elements": [elements[i] for i in self.wanted]}}

        def step(self):
            """What the iterator gives next, or StopIteration."""
            try:
                return next(self.iterator)
            except StopIteration:
                raise
            except (KeyboardInterrupt, GeneratorExit):
                raise Failure("QUERY_WAS_CANCELLED", "Query was cancelled") from None
            except BaseException as error:
                raise Failure("UDF_RUNNING_ERROR", "Iterator error: " + explain(error)) from None

        def start(self, request):
            """Gives all rows at once, or nothing if they have to be asked for one by one."""
            return self.carefully(self.first)

        def first(self):
            returned = run(self.function)
            if self.gives_step_by_step(returned):
                self.iterator = returned
                return {}
            columns = self.columns(self.rows(returned))
            del returned
            self.finish()
            return columns

        def next(self, request):
            """Gives the rows of the next step, or nothing at the end."""
            return self.carefully(self.following)

        def following(self):
            width = len(self.shape["of"])
            while True:
                try:
                    given = self.step()
                except StopIteration:
                    break
                if len(self.wanted) == width:
                    rows = self.rows(given)
                    if rows:
                        return self.columns(rows)
                    continue
                rows = rows_of(given, width)
                if not isinstance(rows, list):
                    raise Failure(
                        "UDF_RUNNING_ERROR", f"PythonStreamingSource expected a list of rows from Python generator, got {type(rows)}"
                    )
                if rows:
                    return self.some_columns(rows)
            self.finish()
            return {}

        def some_columns(self, rows):
            shapes = self.shape["of"]
            for i, row in enumerate(rows):
                if not isinstance(row, (tuple, list)):
                    raise Failure("UDF_RUNNING_ERROR", f"PythonStreamingSource expected each row to be tuple/list, got {type(row)}")
                if len(row) != len(shapes):
                    message = f"PythonStreamingSource row {i} has wrong arity: expected {len(shapes)}, got {len(row)}"
                    raise Failure("UDF_RUNNING_ERROR", message)
            elements = [results([row[i] for row in rows], shapes[i]) for i in self.wanted]
            return {"data": {"kind": "tuple", "size": len(rows), "elements": elements}}

        def turn(self, request):
            """Makes rows out of others."""
            return self.carefully(self.turned, request)

        def turned(self, request):
            returned = run(self.function, *map(to_list, request["args"]))
            if not self.gives_step_by_step(returned):
                return self.columns(self.rows(returned))
            self.iterator = returned
            rows = []
            while True:
                try:
                    rows += self.rows(self.step())
                except StopIteration:
                    self.iterator = None
                    return self.columns(rows)

        def take(self, request):
            run(self.function, *map(to_list, request["args"]))
            return {}

        def flush(self, request):
            run(self.module.function(request["name"]))
            return {}

        def end(self, request):
            self.finish()
            return {}

    tables = []

    def interrupt():
        """Comes from another thread than the code of the user, which may stand still."""
        for table in list(tables):
            iterator = table.iterator
            is_told = attempt(iterator, "cancel")
            is_told = attempt(iterator, "close") or is_told
            if not is_told and table.is_busy:
                signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)

    def on_interrupt(number, frame):
        if any(table.is_busy for table in tables):
            raise KeyboardInterrupt

    # Messages in and out

    requests = os.fdopen(3, "rb", 1 << 16)
    answers = os.fdopen(4, "wb", 1 << 16)
    # What the user's code sees as its input is empty.
    life = os.dup(0)
    os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
    signal.signal(signal.SIGINT, on_interrupt)
    sys.argv = [""]

    def watch_the_engine():
        """Each byte asks for an interruption. The end of the engine is the end of everything, but tables can say goodbye."""
        while os.read(life, 1):
            interrupt()
        if tables:
            interrupt()
            time.sleep(5)
        os._exit(0)

    threading.Thread(target=watch_the_engine, daemon=True).start()

    def receive():
        lengths = requests.read(8)
        if len(lengths) < 8:
            forget()
            os._exit(0)
        head, size = struct.unpack("<II", lengths)
        text = requests.read(head)
        memory = memoryview(requests.read(size))

        def fill(value):
            if "$" not in value:
                return value
            start, length, code = value["$"]
            if length == 0:
                return array(code)
            return memory[start : start + length].cast(code)

        return json.loads(text, object_hook=fill)

    def send(response):
        parts = []
        size = 0

        def outside(value):
            nonlocal size
            start = size
            data = memoryview(value).cast("B") if len(value) else b""
            parts.append(data)
            padding = -len(data) % 8
            parts.append(bytes(padding))
            size += len(data) + padding
            return {"$": [start, len(data), value.typecode if isinstance(value, array) else "B"]}

        text = json.dumps(response, default=outside).encode()
        answers.write(struct.pack("<II", len(text), size))
        answers.write(text)
        for part in parts:
            answers.write(part)
        answers.flush()

    modules = []
    programs = {}
    # Requests to a function that could not be loaded get the same error.
    broken = {}

    def carry_out(program, request):
        action = request["do"]
        if action == "check":
            return check(request)
        if action == "load":
            kind = Table if "last" in request else Aggregate if request["isAggregate"] else Scalar
            programs[program] = kind(request)
            return {}
        return getattr(programs[program], action)(request)

    def forget():
        for table in list(tables):
            table.close()
        for module in modules:
            module.unload()
        modules.clear()
        programs.clear()
        broken.clear()
        gc.collect()

    while True:
        message = receive()
        program = message["program"]
        request = message["request"]
        if request is None:
            forget()
            if message.get("isAwaited"):
                send({})
            continue
        if program in broken:
            send(broken[program])
            continue
        try:
            response = carry_out(program, request)
        except Failure as failure:
            response = {"error": {"code": failure.code, "message": failure.message}}
        except BaseException as error:
            response = {"error": {"code": "UDF_INTERNAL_ERROR", "message": explain(error)}}
        if request["do"] == "load" and "error" in response:
            broken[program] = response
        send(response)
        del message, request, response


serve()
`;
